// Masks the parts of the deployment that an error message could name, so a
// public workflow log never shows them (server#333): the host and user of
// each URL given by name, and plain values given with a leading `=`.
// GitHub masks whole secrets already; their parts it doesn't.
//
//   node .github/scripts/mask-deployment.mjs DATABASE_URL GTFS_S3_ENDPOINT =GTFS_S3_BUCKET
const mask = (v) => {
  // Very short values would mask ordinary words everywhere in the log.
  if (v && v.length >= 4 && !v.includes('\n')) console.log(`::add-mask::${v}`);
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
    continue;
  }
  mask(u.hostname);
  mask(u.host);
  mask(decodeURIComponent(u.username));
}
