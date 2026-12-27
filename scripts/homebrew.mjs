// Makes the Homebrew bottles from the archives of a release and prints the formula:
// node scripts/homebrew.mjs <version> <directory with the archives> [URL of that directory]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [version, dir, url = `https://github.com/udus122/edgeload/releases/download/v${version}`] = process.argv.slice(2);
/** Homebrew's names of the systems. A bottle also installs on later versions of macOS. */
const TAGS = { "darwin-arm64": "arm64_sonoma", "darwin-x64": "sonoma", "linux-arm64": "arm64_linux", "linux-x64": "x86_64_linux" };

const sha256 = (file) => createHash("sha256").update(readFileSync(join(dir, file))).digest("hex");

/** Without a bottle, Homebrew wants up-to-date developer tools, although there is nothing to compile. */
function bottle([target, tag]) {
  const file = `edgeload-${version}.${tag}.bottle.tar.gz`;
  const scratch = mkdtempSync(join(tmpdir(), "bottle-"));
  const keg = join(scratch, "edgeload", version);
  mkdirSync(join(keg, "bin"), { recursive: true });
  execFileSync("tar", ["-xzf", join(dir, `edgeload-${target}.tar.gz`), "-C", keg, "LICENSE"]);
  execFileSync("tar", ["-xzf", join(dir, `edgeload-${target}.tar.gz`), "-C", join(keg, "bin"), "edgeload"]);
  symlinkSync("edgeload", join(keg, "bin/eload"));
  execFileSync("tar", ["-czf", join(dir, file), "-C", scratch, "edgeload"]);
  rmSync(scratch, { recursive: true });
  return `    sha256 cellar: :any_skip_relocation, ${tag}: "${sha256(file)}"`;
}

const source = (target) => `url "${url}/edgeload-${target}.tar.gz"
      sha256 "${sha256(`edgeload-${target}.tar.gz`)}"`;
const system = (name, os) => `  on_${name} do
    on_arm do
      ${source(`${os}-arm64`)}
    end
    on_intel do
      ${source(`${os}-x64`)}
    end
  end`;

console.log(`class Edgeload < Formula
  desc "Load testing from your computer or distributed over several regions"
  homepage "https://edgeload.udus.dev"
  version "${version}"
  license "MIT"

  bottle do
    root_url "${url}"
${Object.entries(TAGS).map(bottle).join("\n")}
  end

${system("macos", "darwin")}

${system("linux", "linux")}

  def install
    bin.install "edgeload"
    bin.install_symlink "edgeload" => "eload"
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/edgeload --version")
  end
end`);
