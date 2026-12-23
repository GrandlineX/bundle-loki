# GrandLineX Loki Bundle

> Sends the log of a GrandLineX app to Grafana Loki

[![npm](https://img.shields.io/npm/v/@grandlinex/bundle-loki?logo=npm)](https://www.npmjs.com/package/@grandlinex/bundle-loki)
[![GitHub](https://img.shields.io/badge/GitHub-bundle--loki-181717?logo=github)](https://github.com/GrandlineX/bundle-loki)
[![License](https://img.shields.io/npm/l/@grandlinex/bundle-loki)](LICENSE)

[![Quality Gate](https://sonarcloud.io/api/project_badges/measure?project=GrandlineX_bundle-loki&metric=alert_status)](https://sonarcloud.io/summary/overall?id=GrandlineX_bundle-loki)
[![Coverage](https://sonarcloud.io/api/project_badges/measure?project=GrandlineX_bundle-loki&metric=coverage)](https://sonarcloud.io/summary/overall?id=GrandlineX_bundle-loki)
[![Reliability](https://sonarcloud.io/api/project_badges/measure?project=GrandlineX_bundle-loki&metric=reliability_rating)](https://sonarcloud.io/summary/overall?id=GrandlineX_bundle-loki)
[![Security](https://sonarcloud.io/api/project_badges/measure?project=GrandlineX_bundle-loki&metric=security_rating)](https://sonarcloud.io/summary/overall?id=GrandlineX_bundle-loki)
[![Maintainability](https://sonarcloud.io/api/project_badges/measure?project=GrandlineX_bundle-loki&metric=sqale_rating)](https://sonarcloud.io/summary/overall?id=GrandlineX_bundle-loki)

**[Documentation](https://www.grandlinex.com/docs/packages/bundle-loki/)** · [API reference](https://www.grandlinex.com/bundle-loki/) · [Changelog](CHANGELOG.md)

Part of [GrandLineX](https://www.grandlinex.com/), a modular TypeScript framework for servers and desktop apps.

> **Version 4 is an alpha version.** Install it with the tag `alpha`, without it npm installs
> the latest stable version. All GrandLineX packages need the same major and minor version.

## Install

```sh
npm install @grandlinex/core@alpha @grandlinex/bundle-loki@alpha
```

## Usage

```ts
import { CoreKernel } from '@grandlinex/core';
import { LokiLogger } from '@grandlinex/bundle-loki';

class Shop extends CoreKernel<any> {
  constructor() {
    super({
      appName: 'Shop',
      appCode: 'shop',
      logger: (kernel) => new LokiLogger(kernel),
    });
  }
}
```

| Setting | |
| --- | --- |
| `LOKI_ENDPOINT` | Address of the server, such as `http://localhost:3100`. Without it the log only goes to the console |
| `LOKI_USER`, `LOKI_PASSWORD` | Login, if the server asks for one |
| `LOKI_TENANT` | Header `X-Scope-OrgID`, for servers with several tenants |
| `GLOBAL_LOG_LEVEL` | Applies to the console and to Loki |

The same settings exist as options, and some more:

```ts
new LokiLogger(kernel, {
  labels: { stage: 'prod' },
  console: false,
});
```

Every line has the labels `app` (the `appCode`), `level` and `channel`:

```
{app="shop", level="error"}
```

Only use labels with values that rarely change, Loki slows down otherwise.

## Good to know

- Lines are collected for two seconds and then sent in the background. `kernel.stop()` sends
  the last ones. If the process ends without it, for example after an uncaught error, lines
  can get lost.
- If the server does not answer, up to 10000 lines wait for it (`maxWaiting`). After that
  the oldest are dropped, and a line in the log tells how many.
- Everything in your log leaves the app. Do not log passwords or tokens, and use HTTPS
  outside of your own network.

## Development

```sh
docker compose up -d
cp .env.example tests/.env
npm test
```

## License

[BSD-3-Clause](LICENSE)
