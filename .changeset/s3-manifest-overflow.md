---
'@storagesdk/adapters': patch
---

Spill S3 adapter snapshot/fork manifests to `.storagesdk.metadata.json` referenced by a single `storagesdk-manifest-ref` bucket tag when the manifest outgrows S3's 50-tag bucket limit, instead of throwing `NotSupported`.
