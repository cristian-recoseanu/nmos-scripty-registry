# Vendored AMWA IS-04 JSON schemas

These are unmodified copies of `APIs/schemas/*.json` from [AMWA-TV/is-04](https://github.com/AMWA-TV/is-04)
(Apache License 2.0, see the upstream repository), one directory per API version. They are used by the
Registration API to validate registered resources (see `src/schemas/`).

| Directory | Upstream branch | Commit |
| --------- | --------------- | ------ |
| `v1.0`  | `v1.0.x` | `4563b5dcd09238f3dcb98ca1453c09900ff8ad82` |
| `v1.1`  | `v1.1.x` | `b836f93d288f8f7f2e1ff63375241b8cc3f8e55b` |
| `v1.2`  | `v1.2.x` | `486622a42fd0d366e294ac019057f78c84e50292` |
| `v1.3`  | `v1.3.x` | `6e87d2d3996c63f1148ab9e06c059182cd8207b8` |

To update, replace a directory with `APIs/schemas` from the newer upstream commit and update the table.
