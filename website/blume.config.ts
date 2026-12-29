import { defineConfig } from "blume";
import { filesystem } from "blume/sources";

export default defineConfig({
  title: "edgeload",
  description: "Distributed load testing with one command, without setting up servers to send the load. The results come out as JSON, CSV or Markdown, to pipe to other tools",
  logo: { image: { light: "/logo-light.svg", dark: "/logo-dark.svg", alt: "" }, text: "edgeload" },
  theme: { accent: "#0f766e" },
  seo: { og: { logo: "/logo-light.svg", fonts: ["Noto Sans JP"] } },
  i18n: {
    defaultLocale: "en",
    locales: [
      { code: "en", label: "English" },
      { code: "ja", label: "日本語" },
    ],
  },
  content: { sources: [filesystem({ root: "docs" })] },
  github: { owner: "udus122", repo: "edgeload", dir: "website" },
  redirects: [
    { from: "/reference", to: "/cli" },
    { from: "/ja/reference", to: "/ja/cli" },
  ],
  deployment: { site: "https://edgeload.udus.dev" },
});
