// ssh2 treats cpu-features as optional and calls it inside a try/catch. The
// real package ships a native `cpufeatures.node`, which esbuild (bb plugin
// build) cannot bundle. Returning an empty CPU-info object keeps ssh2 on its
// JavaScript fallback while letting the server bundle build.
module.exports = function cpuFeatures() {
  return {};
};
