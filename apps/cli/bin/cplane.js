#!/usr/bin/env node
require("../dist/cli.js").main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    console.error(e && e.message ? e.message : e);
    process.exit(1);
  },
);
