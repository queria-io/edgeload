# edgeload website

The documentation site, built with [Blume](https://useblume.dev). English pages are in `docs/`, Japanese pages in `docs/ja/`. Change both together.

```sh
npm install
npm run dev
npm run check   # build, and check the links
```

`npx wrangler deploy` publishes `dist/`.
