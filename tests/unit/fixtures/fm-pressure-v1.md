# FM pressure fixture v1

Schema: `fm-pressure-fixture/1`
ID: `fm-pressure-fixture-v1`
Owner: FM-E00-S02-T03 A1; consumer: FM-E05-S01-T02 (exact file commit and SHA-256 recorded in FM-E00-S02-T03 A1 evidence)
Published: 2026-12-24

Units and null: byte amounts are exact binary GiB in bytes (1 GiB = 2^30 = 1073741824 bytes). `null` means unavailable or omitted: a missing kernel or free reading, no declared peak, or no visible bytes or label for that role. All case IDs, process keys and labels are synthetic; no host names, process ids, login names or real paths appear.

Audience limits: owner and shared views both receive the kernel pressure label and ASHA managed resident bytes (`models`, `vm`, `server`). External program bytes and labels are owner-only; shared views omit them (`null` bytes and `null` label). Every process row flags `overlap_flag=possible`; summed resident bytes are not a unique physical total and no unique physical total may be claimed.

Pressure rule: kernel level 1 = normal, 2 = warning, 4 = critical, and an unavailable reading = unknown. The first normal after pressure is a visible normal with internal recovery hold (`internal_hold=true`); the second consecutive normal recovers. Free percentage and swapped free percentage are comparison data only and never decide the label, visibility or hold.

## Observation sequence

Each 15-second close is shown for owner and shared roles. `free_percent` is the primary comparison reading; `swapped_free_percent` is the 22%/48% free-share swap control and must leave `expected_label`, `panel_visibility` and `internal_hold` unchanged.

| case_id | close_offset_s | kernel_code | free_percent | swapped_free_percent | expected_label | panel_visibility | internal_hold | role |
|---|---:|---:|---:|---:|---|---|---|---|
| C1-owner | 15 | 1 | 22 | 48 | normal | hidden | false | owner |
| C1-shared | 15 | 1 | 22 | 48 | normal | hidden | false | shared |
| C2-owner | 30 | 2 | 48 | 22 | warning | visible | true | owner |
| C2-shared | 30 | 2 | 48 | 22 | warning | visible | true | shared |
| C3-owner | 45 | 4 | 22 | 48 | critical | visible | true | owner |
| C3-shared | 45 | 4 | 22 | 48 | critical | visible | true | shared |
| C4-owner | 60 | 1 | 48 | 22 | normal | visible | true | owner |
| C4-shared | 60 | 1 | 48 | 22 | normal | visible | true | shared |
| C5-owner | 75 | 1 | 22 | 48 | recovered | hidden | false | owner |
| C5-shared | 75 | 1 | 22 | 48 | recovered | hidden | false | shared |
| C6-owner | 90 | null | null | null | unknown | hidden | false | owner |
| C6-shared | 90 | null | null | null | unknown | hidden | false | shared |

## Process attribution oracle

Joined by `case_id` to every observation row above. Each row is one synthetic process identity for the role named in `role`; `references` is the number of references to that identity and `included_once=true` counts its resident bytes once regardless of references. `peak_bytes` is the declared model peak (`null` when no declared peak is supplied) and is never counted as resident use. ASHA managed bytes are the included `models`, `vm` and `server` rows only; the external row is never ASHA. `visible_bytes` and `visible_label` are the expected panel values for that role: `null` when the panel is hidden or when the label is omitted for that role.

| case_id | role | process_key | category | peak_bytes | resident_bytes | references | included_once | overlap_flag | visible_bytes | visible_label |
|---|---|---|---|---:|---:|---:|---|---|---:|---|
| C1-owner | owner | proc-model-1 | models | 8589934592 | 3221225472 | 2 | true | possible | null | null |
| C1-owner | owner | proc-vm-1 | vm | null | 2147483648 | 1 | true | possible | null | null |
| C1-owner | owner | proc-daemon-1 | server | null | 1073741824 | 1 | true | possible | null | null |
| C1-owner | owner | proc-external-1 | external | null | 4294967296 | 1 | true | possible | null | null |
| C1-shared | shared | proc-model-1 | models | 8589934592 | 3221225472 | 2 | true | possible | null | null |
| C1-shared | shared | proc-vm-1 | vm | null | 2147483648 | 1 | true | possible | null | null |
| C1-shared | shared | proc-daemon-1 | server | null | 1073741824 | 1 | true | possible | null | null |
| C1-shared | shared | proc-external-1 | external | null | 4294967296 | 1 | true | possible | null | null |
| C2-owner | owner | proc-model-1 | models | 8589934592 | 3221225472 | 2 | true | possible | 3221225472 | Models |
| C2-owner | owner | proc-vm-1 | vm | null | 2147483648 | 1 | true | possible | 2147483648 | ASHA's VM and containers |
| C2-owner | owner | proc-daemon-1 | server | null | 1073741824 | 1 | true | possible | 1073741824 | ASHA server |
| C2-owner | owner | proc-external-1 | external | null | 4294967296 | 1 | true | possible | 4294967296 | ExampleApp |
| C2-shared | shared | proc-model-1 | models | 8589934592 | 3221225472 | 2 | true | possible | 3221225472 | Models |
| C2-shared | shared | proc-vm-1 | vm | null | 2147483648 | 1 | true | possible | 2147483648 | ASHA's VM and containers |
| C2-shared | shared | proc-daemon-1 | server | null | 1073741824 | 1 | true | possible | 1073741824 | ASHA server |
| C2-shared | shared | proc-external-1 | external | null | 4294967296 | 1 | true | possible | null | null |
| C3-owner | owner | proc-model-1 | models | 8589934592 | 3221225472 | 2 | true | possible | 3221225472 | Models |
| C3-owner | owner | proc-vm-1 | vm | null | 2147483648 | 1 | true | possible | 2147483648 | ASHA's VM and containers |
| C3-owner | owner | proc-daemon-1 | server | null | 1073741824 | 1 | true | possible | 1073741824 | ASHA server |
| C3-owner | owner | proc-external-1 | external | null | 4294967296 | 1 | true | possible | 4294967296 | ExampleApp |
| C3-shared | shared | proc-model-1 | models | 8589934592 | 3221225472 | 2 | true | possible | 3221225472 | Models |
| C3-shared | shared | proc-vm-1 | vm | null | 2147483648 | 1 | true | possible | 2147483648 | ASHA's VM and containers |
| C3-shared | shared | proc-daemon-1 | server | null | 1073741824 | 1 | true | possible | 1073741824 | ASHA server |
| C3-shared | shared | proc-external-1 | external | null | 4294967296 | 1 | true | possible | null | null |
| C4-owner | owner | proc-model-1 | models | 8589934592 | 3221225472 | 2 | true | possible | 3221225472 | Models |
| C4-owner | owner | proc-vm-1 | vm | null | 2147483648 | 1 | true | possible | 2147483648 | ASHA's VM and containers |
| C4-owner | owner | proc-daemon-1 | server | null | 1073741824 | 1 | true | possible | 1073741824 | ASHA server |
| C4-owner | owner | proc-external-1 | external | null | 4294967296 | 1 | true | possible | 4294967296 | ExampleApp |
| C4-shared | shared | proc-model-1 | models | 8589934592 | 3221225472 | 2 | true | possible | 3221225472 | Models |
| C4-shared | shared | proc-vm-1 | vm | null | 2147483648 | 1 | true | possible | 2147483648 | ASHA's VM and containers |
| C4-shared | shared | proc-daemon-1 | server | null | 1073741824 | 1 | true | possible | 1073741824 | ASHA server |
| C4-shared | shared | proc-external-1 | external | null | 4294967296 | 1 | true | possible | null | null |
| C5-owner | owner | proc-model-1 | models | 8589934592 | 3221225472 | 2 | true | possible | null | null |
| C5-owner | owner | proc-vm-1 | vm | null | 2147483648 | 1 | true | possible | null | null |
| C5-owner | owner | proc-daemon-1 | server | null | 1073741824 | 1 | true | possible | null | null |
| C5-owner | owner | proc-external-1 | external | null | 4294967296 | 1 | true | possible | null | null |
| C5-shared | shared | proc-model-1 | models | 8589934592 | 3221225472 | 2 | true | possible | null | null |
| C5-shared | shared | proc-vm-1 | vm | null | 2147483648 | 1 | true | possible | null | null |
| C5-shared | shared | proc-daemon-1 | server | null | 1073741824 | 1 | true | possible | null | null |
| C5-shared | shared | proc-external-1 | external | null | 4294967296 | 1 | true | possible | null | null |
| C6-owner | owner | proc-model-1 | models | 8589934592 | 3221225472 | 2 | true | possible | null | null |
| C6-owner | owner | proc-vm-1 | vm | null | 2147483648 | 1 | true | possible | null | null |
| C6-owner | owner | proc-daemon-1 | server | null | 1073741824 | 1 | true | possible | null | null |
| C6-owner | owner | proc-external-1 | external | null | 4294967296 | 1 | true | possible | null | null |
| C6-shared | shared | proc-model-1 | models | 8589934592 | 3221225472 | 2 | true | possible | null | null |
| C6-shared | shared | proc-vm-1 | vm | null | 2147483648 | 1 | true | possible | null | null |
| C6-shared | shared | proc-daemon-1 | server | null | 1073741824 | 1 | true | possible | null | null |
| C6-shared | shared | proc-external-1 | external | null | 4294967296 | 1 | true | possible | null | null |

## Expected totals and uncertainty

- Models: an 8 GiB peak model (8589934592 bytes) with 3 GiB (3221225472 bytes) resident referenced twice counts once as **3 GiB** managed; never the 8 GiB peak and never 6 GiB doubled for the model.
- ASHA VM and containers: **2 GiB** (2147483648 bytes) managed.
- ASHA server: **1 GiB** (1073741824 bytes) managed.
- ASHA managed total: the three managed rows count once each, 3 + 2 + 1 = **6 GiB** (6442450944 bytes); this is distinct from the model row, which is 3 GiB and never 6 or 8 GiB.
- External program: 4 GiB (4294967296 bytes) is not ASHA managed; owner sees `ExampleApp` with 4 GiB visible, shared views see `null` bytes and `null` label (omitted).
- Possible shared-page overlap: every process row carries `overlap_flag=possible`; summed resident bytes are not a unique physical total and no unique physical total may be claimed.
