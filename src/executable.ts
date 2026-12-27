import { join } from "node:path";
import { ROOT } from "./cli/root";

// esbuild reads this when it is loaded. Commands that edgeload starts, such as Wrangler, have an esbuild of their own.
process.env.ESBUILD_BINARY_PATH = join(ROOT, "esbuild");
await import("./cli/index");
delete process.env.ESBUILD_BINARY_PATH;
