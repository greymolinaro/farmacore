# Security Specification — FarmaCore Firestore Rules

## 1. Data Invariants
1. **UserProfile (`/users/{userId}`)**: A user can only read, create, and update their own profile where `uid == request.auth.uid`. Client creation MUST lock `role == 'clinician'` (no privilege escalation). `createdAt` is immutable.
2. **MedicationMonograph (`/medications/{medId}`)**: Only authenticated users with verified emails (`email_verified == true`) can create, update, or delete monographs they own (`ownerId == request.auth.uid`). List queries must explicitly evaluate `resource.data.visibility == 'clinical_public' || resource.data.ownerId == request.auth.uid`. All string/array fields have strict length bounds.
3. **ApiClientCredential (`/apiClients/{clientId}`)**: Strictly isolated to the owner (`ownerId == request.auth.uid`) on `get`, `list`, `create`, `update`, `delete`. Once `status == 'revoked'`, terminal state locking prevents re-activating or modifying the credential.
4. **SyncAuditLog (`/syncAudits/{auditId}`)**: Strictly isolated to `ownerId == request.auth.uid` on `get`, `list`, `create`. Immutable after creation (`allow update, delete: if false;`).

## 2. The "Dirty Dozen" Adversarial Payloads
1. **Shadow Field Injection on Medication**: Adding `isApprovedAdmin: true` in `create` -> Blocked by `keys().hasOnly(...)`.
2. **Identity Spoofing on User Create**: Setting `uid: "other_user"` in `/users/attacker` -> Blocked by `incoming().uid == request.auth.uid && userId == request.auth.uid`.
3. **Privilege Escalation on User**: Setting `role: "admin"` on `/users/{uid}` -> Blocked by `incoming().role == 'clinician'`.
4. **Unverified Email Write**: Authenticated user with `email_verified: false` attempting `create` on `/medications/123` -> Blocked by `isEmailVerified()`.
5. **ID Poisoning**: Document ID `medId` containing 1,500 chars or `/` or `$` -> Blocked by `isValidId(medId)`.
6. **Array Overflow (DoW)**: Sending `presentations` with 100 entries -> Blocked by `data.presentations.size() <= 25`.
7. **Array Type Poisoning**: Sending `routes: [12345]` instead of strings -> Blocked by `data.routes[0] is string`.
8. **Immutability Bypass**: Updating `ownerId` or `createdAt` on `/medications/{medId}` -> Blocked by `incoming().ownerId == existing().ownerId && incoming().createdAt == existing().createdAt`.
9. **Client Timestamp Forgery**: Sending `createdAt: "2020-01-01"` -> Blocked by `incoming().createdAt == request.time`.
10. **Terminal State Resurrection**: Attempting to update `status: "active"` on a revoked `/apiClients/{clientId}` -> Blocked by `existing().status != 'revoked'`.
11. **Cross-Tenant API Client Listing**: Querying `/apiClients` without filtering by `ownerId == request.auth.uid` -> Blocked by `allow list: if isSignedIn() && resource.data.ownerId == request.auth.uid;`.
12. **Audit Log Tampering**: Attempting `update` or `delete` on `/syncAudits/{auditId}` -> Blocked by `allow update, delete: if false;`.
