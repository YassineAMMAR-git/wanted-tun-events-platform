// Permet aux scripts (tsx) d’importer les modules serveur : « server-only » n’est vérifié que par Next.
const id = require.resolve("server-only");
require.cache[id] = { id, filename: id, loaded: true, exports: {} };
