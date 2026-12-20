# Third-Party Notices

`@penguinharness/world` is licensed under the Apache License, Version 2.0 (see [LICENSE](./LICENSE)).

This distribution ships a self-contained ESM server bundle (`dist/index.js`) and CLI/Web plugin entry points (`src/cli/`, `src/web/`) with **zero runtime `"dependencies"`** in `package.json`. Below are the third-party open-source packages bundled into `dist/index.js` or referenced by the plugin's CLI entry point.

---

## 1. Direct Third-Party Packages

| Package | Version | SPDX License | Copyright / Author | Repository |
|---|---|---|---|---|
| `hono` | `4.13.27` | `MIT` | Copyright (c) 2021-present Yusuke Wada and Hono contributors | https://github.com/honojs/hono |
| `ws` | `8.23.1` / `8.23.4` | `MIT` | Copyright (c) 2011 Einar Otto Stangvik; 2013 Arnout Kazemier; 2016 Luigi Pinca and contributors | https://github.com/websockets/ws |
| `commander` *(CLI export `./cli`)* | `13.1.0` | `MIT` | Copyright (c) 2011 TJ Holowaychuk | https://github.com/tj/commander.js |

---

## 2. Transitive Third-Party Packages Absorbed into `dist/index.js`

Because `tsup.config.ts` bundles non-`node:` imports into the single-file server artifact `dist/index.js` (PRFC-0036 self-contained plugin packaging), the following permissive transitive dependencies are also included in `dist/index.js`, grouped by SPDX license identifier:

### Apache-2.0 (60 packages)
- `@aws-crypto/crc32@5.2.0`, `@aws-crypto/sha256-js@4.0.0`, `@aws-crypto/util@4.0.0` (AWS Crypto Tools Team)
- `@aws-sdk/client-bedrock-runtime@3.1068.0`, `@aws-sdk/core@3.974.20`, `@aws-sdk/credential-provider-cognito-identity@3.972.45`, `@aws-sdk/credential-provider-env@3.972.46`, `@aws-sdk/credential-provider-http@3.972.48`, `@aws-sdk/credential-provider-ini@3.972.53`, `@aws-sdk/credential-provider-login@3.972.52`, `@aws-sdk/credential-provider-node@3.972.55`, `@aws-sdk/credential-provider-process@3.972.46`, `@aws-sdk/credential-provider-sso@3.972.52`, `@aws-sdk/credential-provider-web-identity@3.972.52`, `@aws-sdk/credential-providers@3.1068.0`, `@aws-sdk/eventstream-handler-node@3.972.21`, `@aws-sdk/middleware-eventstream@3.972.17`, `@aws-sdk/middleware-websocket@3.972.28`, `@aws-sdk/nested-clients@3.997.20`, `@aws-sdk/signature-v4-multi-region@3.996.34`, `@aws-sdk/token-providers@3.1066.0`, `@aws-sdk/util-utf8-browser@3.259.0`, `@aws-sdk/xml-builder@3.972.44`, `@aws/lambda-invoke-store@0.2.4` (Amazon Web Services)
- `@chevrotain/gast@13.2.0`, `@chevrotain/regexp-to-ast@13.2.0`, `@chevrotain/utils@13.2.0`, `chevrotain@13.2.0` (Shahar Soel)
- `@google/genai@2.24.0`, `gaxios@7.1.5`, `gcp-metadata@8.1.2`, `google-auth-library@10.7.0`, `google-logging-utils@1.1.3` (Google LLC)
- `@modelcontextprotocol/client@2.3.1`, `@modelcontextprotocol/core@2.3.1` (Anthropic, PBC)
- `@prismshadow/mmsp@0.6.1` (PrismShadow)
- `@smithy/core@3.24.7`, `@smithy/credential-provider-imds@4.3.9`, `@smithy/eventstream-codec@2.2.0`, `@smithy/eventstream-serde-node@2.2.0`, `@smithy/eventstream-serde-universal@2.2.0`, `@smithy/fetch-http-handler@5.4.7`, `@smithy/is-array-buffer@2.2.0`, `@smithy/middleware-stack@2.2.0`, `@smithy/node-http-handler@4.7.8`, `@smithy/protocol-http@3.3.0`, `@smithy/querystring-builder@2.2.0`, `@smithy/signature-v4@3.1.2`, `@smithy/smithy-client@2.5.1`, `@smithy/types@4.21.0`, `@smithy/util-base64@2.3.0`, `@smithy/util-buffer-from@2.2.0`, `@smithy/util-hex-encoding@3.0.0`, `@smithy/util-middleware@3.0.11`, `@smithy/util-stream@2.2.0`, `@smithy/util-uri-escape@3.0.0`, `@smithy/util-utf8@2.3.0` (AWS Smithy Team)
- `detect-libc@2.1.2` (Lovell Fuller)
- `ecdsa-sig-formatter@1.0.11` (D2L Corporation)
- `openai@6.42.0` (OpenAI)

### MIT (95 packages, including `hono` & `ws` above)
- `@anthropic-ai/bedrock-sdk@0.26.4`, `@anthropic-ai/sdk@0.91.1` (Anthropic)
- `@ark/schema@0.56.2`, `@ark/util@0.56.2`, `arkregex@0.0.8`, `arktype@2.2.3` (David Blass)
- `accepts@1.3.8`, `agent-base@7.1.4`, `array-flatten@1.1.1`, `base64-js@1.5.1`, `bignumber.js@9.3.1`, `body-parser@1.20.9`, `bytes@3.1.2`, `call-bind-apply-helpers@1.0.2`, `call-bound@1.0.4`, `content-disposition@0.5.4`, `content-type@1.0.5`, `cookie-signature@1.0.7`, `cookie@0.7.2`, `cross-spawn@7.1.2`, `data-uri-to-buffer@4.0.1`, `debug@2.6.9`, `depd@2.0.0`, `destroy@1.2.0`, `dunder-proto@1.0.1`, `ee-first@1.1.1`, `encodeurl@2.0.0`, `es-define-property@1.0.1`, `es-errors@1.3.0`, `es-object-atoms@1.1.2`, `escape-html@1.0.3`, `etag@1.8.1`, `express@4.22.2`, `extend@3.0.2`, `fetch-blob@3.2.0`, `finalhandler@1.3.2`, `formdata-polyfill@4.0.10`, `forwarded@0.2.0`, `fresh@0.5.2`, `function-bind@1.1.2`, `get-intrinsic@1.3.0`, `get-proto@1.0.1`, `gopd@1.2.0`, `has-symbols@1.1.0`, `hasown@2.0.4`, `hono@4.13.27`, `http-errors@2.0.1`, `https-proxy-agent@7.0.6`, `iconv-lite@0.4.24`, `ipaddr.js@1.9.1`, `json-bigint@1.0.0`, `jwa@2.0.1`, `jws@4.0.1`, `math-intrinsics@1.1.0`, `media-typer@0.3.0`, `merge-descriptors@1.0.3`, `methods@1.1.2`, `mime-db@1.52.0`, `mime-types@2.1.35`, `mime@1.6.0`, `ms@2.0.0`, `negotiator@0.6.3`, `node-domexception@1.0.0`, `node-fetch@3.3.2`, `object-inspect@1.13.4`, `on-finished@2.4.1`, `p-retry@4.6.2`, `parseurl@1.3.3`, `path-key@3.1.1`, `path-to-regexp@0.1.13`, `pkce-challenge@5.0.1`, `proxy-addr@2.0.8`, `range-parser@1.2.1`, `raw-body@2.5.3`, `retry@0.13.1`, `safe-buffer@5.2.1`, `safer-buffer@2.1.2`, `send@0.19.2`, `serve-static@1.16.3`, `shebang-command@2.0.0`, `shebang-regex@3.0.0`, `side-channel-list@1.0.1`, `side-channel-map@1.0.1`, `side-channel-weakmap@1.0.2`, `side-channel@1.1.1`, `statuses@2.0.2`, `supports-color@10.2.2`, `toidentifier@1.0.1`, `type-is@1.6.18`, `unpipe@1.0.0`, `utils-merge@1.0.1`, `vary@1.1.2`, `web-streams-polyfill@3.3.3`, `ws@8.23.1`, `zod@4.6.7`

### ISC (6 packages)
- `inherits@2.0.4`, `isexe@2.0.0` (Isaac Z. Schlueter), `semver@7.8.6` (GitHub Inc.), `setprototypeof@1.2.0` (Wes Todd), `which@2.0.2` (Isaac Z. Schlueter), `yaml@2.9.0` (Eemeli Aro)

### BSD-3-Clause (3 packages)
- `buffer-equal-constant-time@1.0.1` (Brian J. Brennan), `qs@6.16.1` (Jordan Harband / Nathan LaFreniere), `smol-toml@1.9.1` (Cynthia Rey)

### 0BSD (1 package)
- `tslib@1.14.1` (Microsoft Corporation)

---

## 3. License Reference Links

All bundled third-party components use standard permissive open-source licenses:

- **MIT License (`MIT`)**: https://spdx.org/licenses/MIT.html
- **Apache License 2.0 (`Apache-2.0`)**: https://spdx.org/licenses/Apache-2.0.html (also included in this repository's [LICENSE](./LICENSE))
- **ISC License (`ISC`)**: https://spdx.org/licenses/ISC.html
- **BSD 3-Clause License (`BSD-3-Clause`)**: https://spdx.org/licenses/BSD-3-Clause.html
- **BSD Zero Clause License (`0BSD`)**: https://spdx.org/licenses/0BSD.html

Every component retains its respective copyright notice and disclaimer of warranty as distributed by its upstream authors.
