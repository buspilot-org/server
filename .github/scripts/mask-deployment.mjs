// Masks the parts of the deployment that an error message could name, so a
// public workflow log never shows them (server#333): the host and user of
// each URL given by name, and plain values given with a leading `=`.
// GitHub masks whole secrets already; their parts it doesn't.
//
//   node .github/scripts/mask-deployment.mjs DATABASE_URL GTFS_S3_ENDPOINT =GTFS_S3_BUCKET
// Very short values and the default user name would mask ordinary words
// everywhere in the log; they say nothing about the deployment.
const ordinary = new Set(['postgres', 'localhost']);
const mask = (v) => {
  if (v && v.length >= 4 && !v.includes('\n') && !ordinary.has(v)) console.log(`::add-mask::${v}`);
};
for (const arg of process.argv.slice(2)) {
  const plain = arg.startsWith('=');
  const value = process.env[plain ? arg.slice(1) : arg] ?? '';
  if (plain) {
    mask(value);
    continue;
  }
  let u;
  try {
    u = new URL(value);
  } catch {
    // Never print the value: say only which one.
    console.log(`::warning::${arg} is not a URL; its parts are not masked`);
    continue;
  }
  mask(u.hostname);
  mask(u.host);
  mask(u.username);
  try {
    mask(decodeURIComponent(u.username));
  } catch {
    // A malformed escape: the raw user name above is masked.
  }
}
