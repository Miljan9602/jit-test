-- A batch that fails after partially running is retried from the same watermark.
-- swap/lp_event inserts were already idempotent (on conflict do nothing) but
-- episode creation was not, so a retry produced a second episode for the same
-- position and block. This makes it impossible.
begin;

-- collapse any duplicates that already exist, keeping the earliest row
delete from lp_episode a
 using lp_episode b
 where a.position_key = b.position_key
   and a.opened_block = b.opened_block
   and a.id > b.id;

create unique index if not exists ep_poskey_openblock_uidx
  on lp_episode (position_key, opened_block);

commit;
