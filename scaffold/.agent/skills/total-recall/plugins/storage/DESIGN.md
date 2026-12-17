---
version: alpha
name: Storage
description: Capacity, storage placement, file inventory and recovery evidence.
colors:
  primary: "#67d4c0"
  on-primary: "#102323"
  background: "#101719"
  surface: "#192327"
  border: "#344449"
  text: "#edf5f4"
  muted: "#a4b9ba"
  success: "#74d9a6"
  warning: "#f6c66b"
  danger: "#ff8989"
typography:
  headline:
    fontFamily: system-ui
    fontSize: 22px
    fontWeight: 600
  body:
    fontFamily: system-ui
    fontSize: 14px
    lineHeight: 1.5
rounded:
  md: 8px
spacing:
  sm: 8px
  md: 12px
  lg: 16px
components:
  metric:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.md}"
    padding: "{spacing.md}"
  action-button:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    rounded: "{rounded.md}"
    height: 44px
---
# Storage
Capacity and recovery are separate evidence surfaces. Use decimal SI byte units, show observation age, distinguish quotas from physical disks, and never add overlapping APFS capacities. Expose read-only operations through the host runner. No automatic cleanup, downloads, backup creation, or transfer from Home. Display unavailable, partial and unverified states explicitly. Restore drill remains a terminal-only isolated fixture action.
