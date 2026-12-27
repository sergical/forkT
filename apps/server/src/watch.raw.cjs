const { parentPort } = require("node:worker_threads");
const NodeFS = require("node:fs");

const watchers = new Map();

parentPort.on("message", ({ id, path, recursive }) => {
  if (path === undefined) {
    watchers.get(id)?.close();
    watchers.delete(id);
    return;
  }
  const fail = (error) => parentPort.postMessage({ type: "error", id, error }, []);
  try {
    const watcher = NodeFS.watch(path, { recursive }, (event, filename) =>
      parentPort.postMessage({ type: "event", id, event, filename }, []),
    );
    watcher.on("error", fail);
    watchers.set(id, watcher);
    parentPort.postMessage({ type: "ready", id }, []);
  } catch (error) {
    fail(error);
  }
});
