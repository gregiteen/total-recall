---
name: storage
description: "Unified mesh and cloud filestore inventory, capacity, backup, restore and safe storage lifecycle management"
version: 0.1.0
repo_scoped: false
---

# Storage

Unified mesh and cloud filestore inventory, capacity, backup, restore and safe storage lifecycle management

## Usage

This skill is provided by the `storage` Total Recall capability plugin.

### CLI
```bash
total-recall storage --help
total-recall storage status --json
total-recall storage pressure --target 40GiB --json
total-recall storage placement-plan --size 10GB --reserve 5GiB --json
```

Use Storage for capacity, inventory, metadata and recovery evidence. Use System Monitor for cleanup execution, Mesh for transport, Auth for credentials and Google Accounts for Drive access. A placement preview is not authorization; unknown activity or recovery evidence never permits removal. Preserve protected volumes and active work. Copy and restore drills accept only generated fixtures, run in the terminal and do not prove production recoverability. Do not activate a schedule or perform production writes through Storage.
