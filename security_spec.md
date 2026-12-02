# Security Specification — Habs GCSE Vocab List (2028 Exam)

## 1. Data Invariants
1. **Owner-Only PII Isolation**: `/users/{userId}` stores email addresses and profile metadata. Only the owning authenticated user (`request.auth.uid == userId`) or a verified admin can read it. Blanket `isSignedIn()` reads are strictly forbidden.
2. **No Self-Assigned Privileges**: New users creating `/users/{userId}` MUST set `role: "student"`. Users cannot escalate their own `role` to `"teacher"` or write to `/admins/{adminUid}`.
3. **Master Gate on Subcollections**: `/users/{userId}/private/progress` can only be read or written if the parent `/users/{userId}` document exists and belongs to `request.auth.uid`.
4. **Paper Ownership & Immutability**: Every `/papers/{paperId}` document must have `ownerId == request.auth.uid` on creation, `id == paperId`, and `ownerId`, `id`, and `createdAt` are immutable on updates. Only the owner (or verified admin) can edit or delete a paper.
5. **Strict Server Timestamps**: All `createdAt` and `updatedAt` fields MUST equal `request.time` on creation, and `updatedAt` MUST equal `request.time` on update.
6. **Verified Identity Required**: All write operations require `request.auth.token.email_verified == true`.
7. **Volumetric Bounds & Key Hygiene**: All strings have explicit `.size()` caps, all arrays have explicit `.size()` caps and index-0 type guards, and every create/update strictly checks allowed keys (`hasOnly`).

## 2. The "Dirty Dozen" Adversarial Payloads
1. **Privilege Escalation on Signup**: `POST /users/{uid}` with `role: "teacher"` (must fail; only `"student"` allowed on create).
2. **Role Self-Promotion on Update**: `PATCH /users/{uid}` changing `role` from `"student"` to `"teacher"` (must fail).
3. **Shadow Field Injection**: `POST /papers/{id}` including an extra ghost field `isOfficial: true` (must fail via `hasOnly`).
4. **Cross-User PII Read**: Authenticated user B attempting `GET /users/{uidA}` (must fail).
5. **Unverified Email Admin Spoof**: Token with `email: "bernsteinharry2222@gmail.com"` but `email_verified: false` attempting admin list (must fail).
6. **ID Poisoning**: Creating `/papers/{200-char-invalid-id}` with spaces or oversize ID (must fail via `isValidId`).
7. **Owner Spoofing on Paper Create**: User A creating `/papers/p-1` with `ownerId: "userB"` (must fail).
8. **Immutable Field Tampering**: Owner updating `/papers/p-1` while modifying `createdAt` or `ownerId` (must fail).
9. **Client Timestamp Forgery**: Creating `/papers/p-1` with a past/future client timestamp instead of `request.time` (must fail).
10. **Array Overflow / DoW**: Submitting `wordIds` with 500 elements (`> 450`) or non-integer first element `wordIds: ["hack"]` (must fail).
11. **Orphaned Progress Write**: Writing `/users/{uid}/private/progress` when parent `/users/{uid}` does not exist (must fail Master Gate).
12. **Unauthorized Paper Modification / Admin Table Tampering**: User B attempting to update/delete User A's shared paper, or any user attempting to write `/admins/{uid}` (must fail).
