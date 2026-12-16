-- Alert subscriptions follow the change log (server#243): the Engine read all
-- follows, push targets and access every minute. Now it reads them again
-- when one of the tables they come from changes.
--
-- Two more tables, keys only: which device changed (a push target or language
-- set or cleared; the Engine reads the follows again if the device follows
-- anything) and that a follow notice was written (the Engine pushes it now,
-- not at the next minute). An update is sent even when only columns outside
-- the list changed, so the push token never passes through the change log.
alter publication buspilot_engine add table
  public.device (id),
  public.follow_notice (id);
