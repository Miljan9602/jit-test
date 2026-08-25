-- jit-swap · schema
-- Runs on plain PostgreSQL 14+. If the timescaledb extension is available it is
-- enabled and the two big tables become hypertables; everything else is identical.

begin;

-- ---------------------------------------------------------------- meta
create table if not exists meta (
  k text primary key,
  v jsonb not null
);

-- ---------------------------------------------------------------- reference
create table if not exists token (
  address       bytea primary key,
  symbol        text   not null,
  name          text,
  decimals      smallint not null,
  is_reference  boolean not null default false,   -- pricing whitelist
  derived_sei   numeric(38,18),                   -- price in WSEI, maintained by the indexer
  updated_block bigint
);

create table if not exists pool (
  address        bytea primary key,
  token0         bytea not null references token(address),
  token1         bytea not null references token(address),
  fee            int   not null,
  tick_spacing   int   not null,
  created_block  bigint,
  create2_ok     boolean not null default false,  -- verified against DragonSwap's init code hash
  sqrt_price_x96 numeric(78,0),
  tick           int,
  liquidity      numeric(78,0),
  total_volume_usd numeric(38,10) not null default 0,
  total_fees_usd   numeric(38,10) not null default 0,
  swap_count     bigint not null default 0
);
create index if not exists pool_token0_idx on pool (token0);
create index if not exists pool_token1_idx on pool (token1);

create table if not exists block (
  number      bigint primary key,
  ts          timestamptz not null,
  hash        bytea not null,
  parent_hash bytea not null
);
create index if not exists block_ts_idx on block (ts);

-- ---------------------------------------------------------------- swaps
create table if not exists swap (
  ts             timestamptz not null,
  block_number   bigint      not null,
  log_index      int         not null,
  tx_hash        bytea       not null,
  pool           bytea       not null,
  sender         bytea       not null,   -- usually the router
  recipient      bytea       not null,
  origin         bytea       not null,   -- tx.from: the actual trader
  amount0        numeric(78,0) not null,
  amount1        numeric(78,0) not null,
  sqrt_price_x96 numeric(78,0) not null,
  liquidity      numeric(78,0) not null,
  tick_before    int not null,           -- needed for in-range attribution
  tick_after     int not null,
  amount_usd     numeric(38,10),
  fee_usd        numeric(38,10),
  tracked        boolean not null default true,
  primary key (block_number, log_index)
);
create index if not exists swap_pool_ts_idx   on swap (pool, ts desc);
create index if not exists swap_origin_ts_idx on swap (origin, ts desc);
create index if not exists swap_ts_idx        on swap (ts desc);

-- ---------------------------------------------------------------- lp events
do $$ begin
  create type lp_action as enum ('MINT','BURN','COLLECT','INCREASE','DECREASE','TRANSFER');
exception when duplicate_object then null; end $$;

create table if not exists lp_event (
  ts              timestamptz not null,
  block_number    bigint not null,
  log_index       int not null,
  tx_hash         bytea not null,
  pool            bytea not null,
  action          lp_action not null,
  owner           bytea not null,       -- resolved beneficial owner
  raw_owner       bytea not null,       -- as emitted (NPM / staker / vault)
  token_id        numeric(78,0),        -- null for direct pool LPs
  tick_lower      int,
  tick_upper      int,
  liquidity_delta numeric(78,0) not null default 0,
  amount0         numeric(78,0),
  amount1         numeric(78,0),
  value_usd       numeric(38,10),
  episode_id      bigint,
  primary key (block_number, log_index)
);
create index if not exists lp_event_owner_ts_idx  on lp_event (owner, ts desc);
create index if not exists lp_event_pool_ts_idx   on lp_event (pool, ts desc);
create index if not exists lp_event_ts_idx        on lp_event (ts desc);
create index if not exists lp_event_episode_idx   on lp_event (episode_id) where episode_id is not null;

-- ---------------------------------------------------------------- live position state
create table if not exists position (
  position_key   bytea primary key,     -- keccak(pool, ownerScope, tickLower, tickUpper) or the tokenId
  token_id       numeric(78,0) unique,
  pool           bytea not null,
  owner          bytea not null,
  tick_lower     int not null,
  tick_upper     int not null,
  liquidity      numeric(78,0) not null default 0,
  peak_liquidity numeric(78,0) not null default 0,
  opened_ts      timestamptz,
  opened_block   bigint,
  last_ts        timestamptz,
  open_episode_id bigint,
  source         text not null default 'DIRECT',   -- DIRECT | NPM | STAKER | ALM
  pre_history    boolean not null default false    -- open before we started; never emits an episode
);
create index if not exists position_pool_idx  on position (pool);
create index if not exists position_owner_idx on position (owner);
create index if not exists position_open_idx  on position (open_episode_id) where open_episode_id is not null;

-- ---------------------------------------------------------------- episodes
create table if not exists lp_episode (
  id             bigint generated always as identity primary key,
  opened_ts      timestamptz not null,
  closed_ts      timestamptz,
  duration_s     int,                    -- set on close; THE gap column
  pool           bytea not null,
  owner          bytea not null,
  position_key   bytea not null,
  token_id       numeric(78,0),
  tick_lower     int not null,
  tick_upper     int not null,
  width_ratio    numeric(14,2),
  opened_block   bigint not null,
  closed_block   bigint,
  liquidity_peak numeric(78,0) not null default 0,

  notional_open_usd   numeric(38,10),
  notional_close_usd  numeric(38,10),
  fees_usd            numeric(38,10),
  fees_exact          boolean not null default false,

  window_volume_usd   numeric(38,10),
  in_range_volume_usd numeric(38,10),
  swap_count          int,
  distinct_counterparties int,
  baseline_volume_usd numeric(38,10),
  spike_ratio         numeric(18,6),
  dominance           numeric(18,6),
  fee_capture_share   numeric(18,6),
  fee_per_capital_sec numeric(38,18),
  remint_ratio        numeric(18,6),

  klass          text not null default 'OPEN',
  score          numeric(6,3),
  pre_history    boolean not null default false
);
-- the chart's primary query: viewport ∩ gap
create index if not exists ep_dur_open_idx   on lp_episode (duration_s, opened_ts desc)
  where closed_ts is not null and not pre_history;
create index if not exists ep_open_ts_idx    on lp_episode (opened_ts desc);
create index if not exists ep_closed_ts_idx  on lp_episode (closed_ts desc) where closed_ts is not null;
create index if not exists ep_pool_idx       on lp_episode (pool, opened_ts desc);
create index if not exists ep_owner_idx      on lp_episode (owner, opened_ts desc);
create index if not exists ep_klass_idx      on lp_episode (klass, opened_ts desc);
create index if not exists ep_live_idx       on lp_episode (opened_ts desc) where closed_ts is null;
create unique index if not exists ep_poskey_live_idx on lp_episode (position_key) where closed_ts is null;

-- ---------------------------------------------------------------- rollups
-- Maintained incrementally by the indexer. Two grains; the API date_bins upward.
create table if not exists bucket_60 (
  bucket      timestamptz not null,
  pool        bytea not null,
  volume_usd  numeric(38,10) not null default 0,
  fees_usd    numeric(38,10) not null default 0,
  swaps       int not null default 0,
  traders     int not null default 0,
  close_sqrt  numeric(78,0),
  primary key (pool, bucket)
);
create index if not exists b60_bucket_idx on bucket_60 (bucket desc);

create table if not exists bucket_3600 (
  bucket      timestamptz not null,
  pool        bytea not null,
  volume_usd  numeric(38,10) not null default 0,
  fees_usd    numeric(38,10) not null default 0,
  swaps       int not null default 0,
  traders     int not null default 0,
  close_sqrt  numeric(78,0),
  primary key (pool, bucket)
);
create index if not exists b3600_bucket_idx on bucket_3600 (bucket desc);

commit;

-- ---------------------------------------------------------------- optional: timescale
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'timescaledb') then
    create extension if not exists timescaledb;
    begin
      perform create_hypertable('swap','ts', chunk_time_interval => interval '1 day',
                                migrate_data => true, if_not_exists => true);
      perform create_hypertable('lp_event','ts', chunk_time_interval => interval '7 days',
                                migrate_data => true, if_not_exists => true);
      raise notice 'timescaledb: hypertables enabled';
    exception when others then
      raise notice 'timescaledb present but hypertable conversion skipped: %', sqlerrm;
    end;
  else
    raise notice 'timescaledb not available - running on plain postgres (this is fine)';
  end if;
end $$;
