// Static site Worker for BAMANIA'S TECH.
// Pure static passthrough: the asset layer already serves / index.html and
// rewrites /plans.html to the clean /plans URL, so this Worker must not add its
// own redirects (doing so loops 307 <-> 308).
export default {
  async fetch(request, env) {
    return env.ASSETS.fetch(request);
  },
};
