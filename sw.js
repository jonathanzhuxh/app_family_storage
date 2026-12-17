'use strict';

importScripts('/shared/sw-core.js?v=1');

self.initShellServiceWorker({
  cacheName: 'family-storage-shell-v15',
  cachePrefix: 'family-storage-shell-',
  allowPrefixes: [new URL('./', self.location).pathname],
  shellUrls: [
    './',
    './manifest.webmanifest?v=2',
    './assets/favicon.ico?v=2',
    './assets/favicon.svg?v=2',
    './assets/favicon-32.png?v=2',
    './assets/favicon-16.png?v=2',
    './assets/icon-180.png?v=2',
    './assets/icon-192.png?v=2',
    './assets/icon-512.png?v=2',
    './site/app.css?v=10',
    './site/app.js?v=11',
  ],
});
