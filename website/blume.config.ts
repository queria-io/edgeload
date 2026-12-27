import { defineConfig } from "blume";
import { filesystem } from "blume/sources";

export default defineConfig({
  title: "edgeload",
  description: "Load test your API or website from several regions, with one command",
  theme: { accent: "#0f766e" },
  seo: { og: { fonts: ["Noto Sans JP"] } },
  i18n: {
    defaultLocale: "en",
    locales: [
      { code: "en", label: "English" },
      { code: "ja", label: "日本語" },
    ],
  },
  content: { sources: [filesystem({ root: "docs" })] },
  navigation: {
    featured: [{ label: { en: "GitHub", ja: "GitHub" }, href: "https://github.com/queria-io/edgeload", icon: "external-link" }],
  },
  deployment: { site: "https://edgeload.queria.io" },
});
