-- カレンダーに入れる予定（整体・税理士相談のような小さい用事）は、誰の用事かが
-- 分からないと読めない。書いた人（created_by）とは別で、人の代わりに入れることも
-- あるので列を分ける。null は「みんなの予定」。
alter table public.notices
  add column if not exists who uuid references public.members(id) on delete set null;

-- kind には check が付いている。'event'（カレンダーだけに出る予定）を足さないと
-- 保存が 23514 で弾かれる。
alter table public.notices drop constraint if exists notices_kind_check;
alter table public.notices add constraint notices_kind_check
  check (kind = any (array['notice', 'meeting', 'memo', 'event']));
