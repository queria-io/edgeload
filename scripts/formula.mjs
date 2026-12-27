// Prints the Homebrew formula of a release: node scripts/formula.mjs <version> <directory with the archives>
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const [version, dir] = process.argv.slice(2);
const source = (target) => {
  const file = `edgeload-${target}.tar.gz`;
  const sha256 = createHash("sha256").update(readFileSync(join(dir, file))).digest("hex");
  return `url "https://github.com/udus122/edgeload/releases/download/v${version}/${file}"\n      sha256 "${sha256}"`;
};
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
