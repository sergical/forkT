// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer takes a server factory.
import * as NodeHttp from "node:http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { FORKT_LOCAL_UPDATES, isLocalForkVersion } from "@t3tools/shared/cliRelease";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

const manifestName = "latest-mac.yml";
const readManifest = Schema.decodeEffect(
  fromYaml(Schema.Struct({ version: Schema.String, path: Schema.String, sha512: Schema.String })),
);

// electron-updater's generic provider needs HTTP. Expose only the staged ZIP and its
// checksum on a private loopback URL, without forwarding arbitrary URLs from the YAML.
export const openForkLocalFeed = Effect.fn("desktop.updates.openForkLocalFeed")(function* (
  baseDir: string,
  currentVersion: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(baseDir, FORKT_LOCAL_UPDATES);
  const manifest = path.join(directory, manifestName);
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
  const server = yield* NodeHttpServer.make(NodeHttp.createServer, { host: "127.0.0.1", port: 0 });
  if (server.address._tag === "UnixPathAddress") return yield* Effect.die("Expected a TCP port");
  const prefix = `/${yield* Effect.sync(() => SecureRandom.uuidV4Unsafe())}/`;
  const missing = HttpServerResponse.empty({ status: 404 });
  yield* server.serve(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (request.method !== "GET" || !request.url.startsWith(prefix)) return missing;
      const name = request.url.slice(prefix.length).split("?", 1)[0];
      if (name === manifestName && !(yield* fs.exists(manifest))) {
        return HttpServerResponse.jsonUnsafe({ version: currentVersion, files: [] });
      }
      const {
        version,
        path: file,
        sha512,
      } = yield* readManifest(yield* fs.readFileString(manifest));
      if (
        !isLocalForkVersion(version) ||
        !["arm64", "x64", "universal"].some((arch) => file === `forkT-${version}-mac-${arch}.zip`)
      )
        return missing;
      const zip = path.join(directory, file);
      const info = yield* fs.stat(zip);
      if (info.type !== "File") return missing;
      const size = Number(info.size);
      if (name === manifestName) {
        return HttpServerResponse.jsonUnsafe({ version, files: [{ url: file, sha512, size }] });
      }
      if (name !== file) return missing;
      return HttpServerResponse.stream(fs.stream(zip), {
        contentType: "application/zip",
        contentLength: size,
      });
    }).pipe(Effect.orElseSucceed(() => missing)),
  );
  return {
    url: `http://127.0.0.1:${server.address.port}${prefix}`,
    changes: fs.watch(directory).pipe(
      Stream.filter((event) => event.path === manifestName),
      Stream.debounce("200 millis"),
    ),
  };
});
