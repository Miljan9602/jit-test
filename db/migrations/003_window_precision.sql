-- Two defects in the episode window, both fixed here.
--
-- 1. WINDOW PRECISION. closeEpisode bounded the window by timestamp alone. Every log in a
--    block shares one timestamp, so an atomic JIT — mint and burn in the SAME block, which is
--    the entire point of this tool — counted every other swap in that block as its own window
--    volume. The position can only have earned on swaps that executed BETWEEN its mint and its
--    burn, and within a block that ordering is log_index. Storing the log index of the opening
--    and closing events makes the window a real (block, log_index) range.
--
-- 2. NUMERIC RANGE. spike_ratio and dominance were numeric(18,6) — twelve integer digits.
--    dominance is peak_liquidity / pool_liquidity, and pool liquidity can legitimately be 0
--    (an uninitialised pool, or one whose slot0 read failed), in which case the divisor fell
--    back to 1 and dominance became the raw uint128 peak: ~1e18, which overflows the column and
--    kills the whole batch with `numeric field overflow`. The engine now clamps both, but the
--    column should not be the thing that decides what is representable.

begin;

alter table lp_episode add column if not exists opened_log_index int;
alter table lp_episode add column if not exists closed_log_index int;

-- 3. TWO CYCLES IN ONE BLOCK. The idempotency index from 002 was (position_key, opened_block).
--    That is right for a replay — the same mint retried must not open a second episode — but it
--    also silently merged two GENUINE mint→burn cycles of the same position inside one block:
--    the second mint hit `on conflict do nothing`, the fallback select handed back the already
--    CLOSED first episode, and the second burn overwrote it. One row where there were two, for
--    precisely the same-block churn this tool measures.
--
--    opened_log_index separates them without weakening replay protection: a replayed mint has
--    the same log index, a second cycle does not.
drop index if exists ep_poskey_openblock_uidx;
create unique index if not exists ep_poskey_openpos_uidx
  on lp_episode (position_key, opened_block, opened_log_index);

alter table lp_episode alter column spike_ratio type numeric(30,6);
alter table lp_episode alter column dominance   type numeric(30,6);

-- The live position needs to carry the opening log index too, or a restart loses the lower
-- bound of the window for every position that was already open.
alter table position add column if not exists opened_log_index int;

-- Existing rows were written by the pre-fix engine: their window metrics were computed before
-- the batch's own swaps were flushed, so every same-block episode recorded swap_count = 0 and
-- was classified NO_CAPTURE with $0 volume. That data is wrong and cannot be repaired in place
-- (the tick path needed for in-range attribution is not recoverable from what was stored), so
-- mark it rather than let it silently contaminate any measurement.
alter table lp_episode add column if not exists pre_fix boolean not null default false;
update lp_episode set pre_fix = true where closed_ts is not null;

commit;
