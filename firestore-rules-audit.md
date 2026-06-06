# Firestore Rules Audit

Date: 2026-06-04
Project: mercado-facil-2026
Database: `(default)`, Standard, Firestore Native, location `nam5`

## Codebase Findings

The app is a static browser app using Firebase compat SDKs. Firestore paths added:

- `usuarios/{uid}/produtos/{codigo}`
- `usuarios/{uid}/rascunhos/{id}`

Queries/listeners:

- Realtime listener on the signed-in user's `produtos` subcollection.
- Realtime listener on the signed-in user's `rascunhos` subcollection.
- No `where`, `orderBy`, or `limit` queries are used.

Authentication:

- The app signs in with Firebase Anonymous Auth.
- Rules scope all reads/writes to `request.auth.uid == userId`.

Data model:

- Produto requires `cod`, `nome`, `preco`, `imagem`, `origem`, `marca`, `codigoAnterior`, `nfce`, `updatedAt`.
- Rascunho requires `id`, `cod`, `nome`, `preco`, `imagem`, `origem`, `nfce`, `ordem`, `updatedAt`.
- Strings are size-limited. Image fields must be empty or `http/https`.
- Product price must be positive; draft price may be zero because imported drafts can be incomplete.

## Devil's Advocate Review

1. Public list exploit: denied because all reads require matching authenticated owner UID.
2. Unauthorized read/write: denied by `isOwner(userId)`.
3. Update bypass: create and update both call the same validator.
4. Ownership hijacking: no owner field is trusted in document data; ownership comes from the path and auth token.
5. Immutable field modification: no immutable created field is stored yet; document id equality protects `cod` and `id`.
6. Type juggling: validators check strings, numbers, timestamps, URL format, and ranges.
7. Required field omission: blocked by `hasAll`.
8. Schema pollution: blocked by `hasOnly`.
9. Resource exhaustion: strings and URLs have explicit length caps.
10. Timestamp manipulation: `updatedAt` must be a timestamp no later than request time plus one minute.
11. Privilege escalation: no role/admin fields exist.
12. Query mismatch: app only lists owner subcollections, which the rules allow.

## Auditor Assessment

```json
{
  "score": 5,
  "summary": "Rules are a secure prototype for single-owner anonymous user data. They enforce path-based ownership, strict schemas, type checks, size limits, and validator reuse on create and update.",
  "findings": []
}
```

