import { defineConfig } from "blume";
import { filesystem } from "blume/sources";

export default defineConfig({
  title: "edgeload",
  description: "Distributed load testing for your API or website from several regions, with one command",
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
  navigation: {
    featured: [{ label: { en: "GitHub", ja: "GitHub" }, href: "https://github.com/udus122/edgeload", icon: "external-link" }],
  },
  deployment: { site: "https://edgeload.udus.dev" },
});
