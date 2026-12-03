-- Follow scope audience (server#122): its own migration, because a new enum
-- value cannot be used in the transaction that adds it. The rest is in
-- 20261221100100_audience_follows.sql.

alter type public.follow_scope add value 'audience';
