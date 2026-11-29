# Dashboard user management and access control (Amendment 1.3)

> **Status: APPROVED ARCHITECTURE, IMPLEMENTED AND TESTED ON AN ISOLATED DATABASE, NOT
> DEPLOYED.** Written 28 November 2026; built the same day (see section 26 for what was
> built, the differences and the defaults used for pending decisions).
> This chapter is the authoritative specification for dashboard accounts, system
> roles, business positions, permissions and outlet access. It replaces the
> nine-role model in [Roles, permissions and outlet scope](14-rbac-and-permissions.md).
> Chapter 14's matrix still generates the permission keys and still authorizes accounts
> that have not been converted yet (section 26.2).
>
> Every statement in this chapter is labelled by its kind:
>
> | Label | Meaning |
> |---|---|
> | **Decision** | Confirmed by the business. Not open to reinterpretation by the build. |
> | **Current** | Verified in the repository on 28 November 2026. |
> | **Proposed** | Technical design recommended by this document. It can change during implementation if the decision it serves is still met. |
> | **Pending** | Needs an answer. Listed in section 23 and in [Open questions](42-open-questions.md), Group 5. |

## 1. Executive summary and scope

Bob's Momo is replacing a fixed set of nine hard-coded roles with a model in which
the Owner decides, through the dashboard, who can do what and where.

**The one principle that drives everything else (Decision):** a *user account*, a
*system role*, a *business position*, a *permission* and an *outlet scope* are five
different things. None of them is stored in, or derived from, another.

| Concept | Answers | Example |
|---|---|---|
| Dashboard user account | Who is signing in | `rakesh.ops` |
| System role | Is this the Owner, the Admin, or neither | `OWNER`, `ADMIN`, none |
| Business position | What job title(s) does the person hold | Store Manager, Purchase Manager |
| Permission | What action is allowed | `purchase.request.approve` |
| Outlet scope (per module) | Where the action is allowed | Sales: Patharagadia; Inventory: all outlets |

**In scope:** dashboard accounts, the two system roles, business positions,
permission inheritance and overrides, module-specific outlet access, authentication
and password lifecycle for dashboard accounts, backend authorization, audit, and the
screens needed to manage all of it.

**Out of scope (Decision):** Employee Management, employee logins, attendance,
shifts, leave, salary and task-assignee rules. Those keep their current documentation
in [Employees, attendance and shifts](18-employees-attendance-shifts.md) and will be
redesigned separately. See section 24.

## 2. Business requirements

| ID | Requirement | Kind |
|---|---|---|
| BR-AC-01 | There are exactly two system roles, OWNER and ADMIN. No other system role exists. | Decision |
| BR-AC-02 | There is exactly one primary Owner account. It cannot be deleted, disabled, demoted or locked out through normal user management. | Decision |
| BR-AC-03 | ADMIN (WideAngle, the technical administrator) has full application access, but cannot transfer, replace, disable, demote, delete or change the credentials of the Owner. | Decision |
| BR-AC-04 | Owner and Admin create and manage dashboard accounts. The username is chosen by them and must be unique. | Decision |
| BR-AC-05 | Business positions are created, renamed, configured and archived by Owner and Admin at run time. No position list is hard coded. | Decision |
| BR-AC-06 | A user can hold several positions; a position can be held by several users. | Decision |
| BR-AC-07 | Each position carries baseline permissions. A user's inherited permissions are the union of the baselines of all their positions. | Decision |
| BR-AC-08 | Each permission can be individually set to Inherit, Grant or Deny for one user. Deny always wins. | Decision |
| BR-AC-09 | Outlet access is configured separately for each module. A single global outlet list is not sufficient. | Decision |
| BR-AC-10 | Positions decide *what*; module outlet access decides *where*. A position never grants an outlet. | Decision |
| BR-AC-11 | Every protected API checks permission and outlet on the server. The frontend is never trusted. | Decision |
| BR-AC-12 | The initial password is a temporary one typed by Owner/Admin (example agreed: `password1234`). It must be changed at first sign-in. | Decision |
| BR-AC-13 | Only Owner and Admin can see anyone's permission configuration. Ordinary users get no "My access" screen. | Decision |
| BR-AC-14 | Accounts are disabled, never deleted. History stays intact. | Decision |
| BR-AC-15 | Every account, position, permission, outlet-access and password event is audited, without secrets. | Decision |
| BR-AC-16 | The screens stay simple enough for the Owner to use without understanding permission keys. | Decision |

## 3. Access-control architecture

```mermaid
flowchart LR
  U[Dashboard user account] -->|has 0..1| SR[System role<br/>OWNER or ADMIN]
  U -->|holds 0..n| P[Business positions]
  P -->|baseline| BP[Position permissions<br/>granted only]
  U -->|0..n| OV[User overrides<br/>GRANT or DENY]
  U -->|per module| OS[Module outlet access<br/>All outlets or a list]
  BP --> EP{{Effective permissions}}
  OV --> EP
  SR -->|bypasses resolution:<br/>every permission, every outlet| EP
  EP --> AZ[Server authorization<br/>on every request]
  OS --> AZ
```

- **System role holders (Owner, Admin)** do not use positions, overrides or outlet
  lists. They hold every permission in the catalogue at every outlet, subject only to
  the protection rules in section 4 and section 12 (Proposed: positions, overrides
  and outlet access are hidden and ignored for them).
- **Everyone else** gets: union of position baselines, plus individual grants, minus
  individual denials, applied within the outlets configured for the module the
  permission belongs to.

## 4. System roles: OWNER and ADMIN

### 4.1 OWNER (Decision)

The primary business owner. Exactly one account.

| Can | Cannot (through any dashboard function) |
|---|---|
| Use every module at every outlet | Be deleted |
| Create, edit, disable and reactivate dashboard users | Be disabled, by anyone including themselves |
| Reset any other user's password | Lose the OWNER role |
| Create, rename, configure and archive positions | Have a second Owner created beside them |
| Assign several positions to a user | Be locked out permanently (recovery exists, 12.4) |
| Set individual Grant/Deny overrides | |
| Configure module outlet access | |
| See every user's effective access and its sources | |
| Read the audit log and account activity | |
| Manage business configuration (outlets, categories, units, departments) | |
| Disable and reactivate the Admin account (Proposed, 12.2) | |

### 4.2 ADMIN (Decision)

WideAngle's technical administrator. Full operational and technical access.

| Can | Cannot |
|---|---|
| Use every module at every outlet, view all business data and reports | Transfer ownership |
| Create, edit, disable and reactivate ordinary dashboard users | Delete, disable or demote the Owner |
| Reset ordinary users' passwords | Change the Owner's username, password or status through user management |
| Create and manage positions and their baselines | Create a second Owner or silently replace the Owner |
| Set overrides and outlet access | Bypass ownership protection by any API |
| Use technical and testing functions (dead outbox, health, diagnostics) | Grant itself or anyone the OWNER role |

**Pending P-01:** how many ADMIN accounts may exist. Recommendation: exactly one,
created by the provisioning script, not by the dashboard.

### 4.3 What is not a system role

Store Manager, Inventory Controller, Counter and every other job title are
positions (section 6). They can be renamed, archived and reconfigured; a system role
cannot. No position can carry the protections or the bypass of a system role.

## 5. Dashboard user management

### 5.1 Account fields

| Field | Rule | Kind |
|---|---|---|
| Username | Unique, chosen by Owner/Admin, see 5.2 | Decision; rules Proposed |
| Password hash | argon2id via the existing `PasswordService`; plaintext never stored | Current mechanism, reused |
| Status | `ACTIVE` or `DISABLED` | Decision |
| System role | `OWNER`, `ADMIN` or none | Decision |
| Positions | 0..n | Decision |
| Module outlet access | Per module, see section 11 | Decision |
| Must change password | Set on create and on reset | Current (`mustReset`) |
| Created by, created at, updated at, last login | Recorded | Proposed (`createdById` is new); others Current |
| Security metadata | Failed sign-ins, lock-until, access version | Current, plus access version (Proposed) |

No other mandatory business field is introduced. Email stays optional as it is
today. A display name is **Pending P-02**.

### 5.2 Username rules (Proposed, based on the current schema)

- Trimmed, then lower-cased before storage and before comparison, so `Rakesh.Ops`
  and `rakesh.ops` are the same account. Sign-in accepts any case.
- 3 to 40 characters: letters, digits, dot, dash, underscore (the current
  `usernameSchema`).
- Unique across all accounts, including disabled ones. A disabled account's username
  is not released for reuse, so audit history keeps pointing at one person.
- A duplicate is rejected with: *"That username is already taken. Choose another."*
- The internal id (UUID) is never used or shown as a username.
- The `bmemp` prefix stays reserved while the Employee scope is unresolved (Current
  rule; see section 24).
- Changing a username is allowed for ordinary users by Owner/Admin and audited with
  old and new values. The Owner's username is changed only through the recovery
  procedure (12.4).

### 5.3 Account status

| Status | Can sign in | Protected APIs | Existing sessions |
|---|---|---|---|
| `ACTIVE` | Yes | Per permissions | Valid |
| `DISABLED` | No | Refused | Ended on the next request (section 14.6) |

**Current:** the schema also has `SUSPENDED`. Proposed: stop issuing it; treat it as
`DISABLED` until a migration folds it in. Disabling never deletes the account,
its positions, its overrides or its outlet access, so reactivation restores the
previous configuration exactly. Reactivation sets "must change password" only if
Owner/Admin also resets the password.

## 6. Business position management

### 6.1 Rules (Decision)

1. Positions are business designations, never system roles.
2. A position's **name grants nothing**. Only its baseline does.
3. A user can hold several positions; a position can be held by several users.
4. Editing a baseline changes the inherited permissions of every holder at once.
5. Individual overrides are never touched by baseline changes.
6. A position that users depend on cannot be deleted. It can be archived (6.3).
7. Audit history keeps the position's id and the name it had at the time.

### 6.2 Position fields (Proposed)

Name (unique among active positions, case-insensitive, 2 to 60 characters),
optional description, status (`ACTIVE` or `ARCHIVED`), baseline permission set,
created by/at, updated at, version (for concurrent edits).

### 6.3 Archive and delete

| Action | Allowed when | Effect |
|---|---|---|
| Archive | Always, after confirmation | Position disappears from pickers. **Proposed:** an archived position contributes **nothing** to its holders, and its holders are listed in the confirmation so Owner/Admin can reassign them first. |
| Reactivate | Archived position | Contributes again to everyone still holding it. |
| Delete | Never assigned to anyone, ever | Removed. Otherwise only archive is offered. |

**Pending P-03:** whether archiving should be blocked while holders exist (strict),
or allowed with the warning above (recommended).

## 7. Multiple positions per user

### 7.1 Example (Decision)

`operations_manager` holds Store Manager, Inventory Controller and Purchase Manager.
Their inherited permissions are every permission granted by any of the three.

```mermaid
flowchart TB
  SM[Store Manager<br/>sales.entry.create<br/>sales.entry.read<br/>inventory.stock.read] --> UNION
  IC[Inventory Controller<br/>inventory.stock.read<br/>inventory.adjustment.create] --> UNION
  PM[Purchase Manager<br/>purchase.request.read<br/>purchase.request.approve] --> UNION
  UNION((Union)) --> INH[Inherited: 6 distinct permissions<br/>inventory.stock.read counted once]
```

### 7.2 What happens when

| Event | Result |
|---|---|
| A second position is assigned | New baseline permissions are added. Existing overrides stay. A Deny override still blocks a permission the new position grants. |
| A position is removed from the user | Permissions only that position gave are lost. Permissions also granted by another held position stay. Overrides stay. |
| A held position is archived | It contributes nothing (6.3). Same result as removing it from every holder, but reversible. |
| A position's baseline changes | Every holder's inherited set changes. Overrides do not. Sessions pick it up on their next request (14.6). |
| Three positions grant the same permission | Granted once. Removing one of the three changes nothing. |
| Two positions grant a permission the user has a Deny for | Denied. |
| No position grants a permission but the user has a Grant | Granted. |
| Positions differ on outlets | Not possible: outlets are not on positions (section 11). |

## 8. Permission catalogue

### 8.1 Source

**Current:** the catalogue is the 86 keys in the matrix of
[chapter 14](14-rbac-and-permissions.md), generated into
`packages/shared/src/permissions.ts`. Every key maps to a real endpoint. This
chapter keeps the same keys (format `module.resource.action`); it does **not**
invent new modules or operations. The illustrative identifiers in the business brief
(`sales.view`, `users.create` and so on) map onto these real keys.

**Proposed:** the catalogue stays defined in code. It is the list of things the code
can check, and a permission that no endpoint checks is meaningless. What becomes data
is which positions and users hold which keys.

### 8.2 Access modules

Each key belongs to one access module. Outlet access (section 11) is configured per
module.

| Module | Outlet-scoped | Contains |
|---|---|---|
| Sales | Yes | Daily sales entry |
| Inventory | Yes for stock, ledger, wastage, adjustments, transfers, reorder levels; No for the item master | `inventory.*` |
| Purchase | Yes for requests and purchases; No for vendors and price history | `purchase.*`, `vendor.*` |
| Reports | Yes | `analytics.*` |
| Tasks | Yes for tasks; No for templates and recurrences | `task.*` |
| CRM | Yes for customers, redemption and CRM reports; No for game and reward set-up | `crm.*` |
| Messaging | Yes for broadcast and read; No for direct messages | `messaging.*` |
| Workforce | Yes | `workforce.*` (Employee scope, section 24) |
| Settings | No | `admin.department.manage` |
| Account | No | Sign-in, own password, own notifications |

### 8.3 Catalogue

"Outlet-scoped: No" means the key acts on shared data (the item master, vendors,
game set-up), so module outlet access does not apply to it. "Requires" lists the key
without which the action is unusable in practice. It is **never granted
automatically** (8.4).

| Key | Module | Outlet-scoped | Sensitivity | Requires (not auto-granted) | Who can hold it |
|---|---|---|---|---|---|
| `auth.session.create` | Account | No | Medium | - | Every active account, implicitly (not configurable) |
| `auth.password.change` | Account | No | Medium | - | Every active account, implicitly (not configurable) |
| `auth.password.reset_other` | Account | No | Medium | - | Owner/Admin only (system rule, not position-grantable) |
| `admin.user.create` | Settings | No | Medium | - | Owner/Admin only (system rule, not position-grantable) |
| `admin.user.read` | Settings | No | Low | - | Owner/Admin only (system rule, not position-grantable) |
| `admin.user.update` | Settings | No | Medium | - | Owner/Admin only (system rule, not position-grantable) |
| `admin.user.disable` | Settings | No | Medium | - | Owner/Admin only (system rule, not position-grantable) |
| `admin.user.assign_role` | Settings | No | Medium | - | Owner/Admin only (system rule, not position-grantable) |
| `admin.user.assign_outlet` | Settings | No | Medium | - | Owner/Admin only (system rule, not position-grantable) |
| `admin.audit.read` | Settings | No | Low | - | Owner/Admin only (system rule, not position-grantable) |
| `admin.outlet.manage` | Settings | No | Medium | - | Owner/Admin only (system rule, not position-grantable) |
| `admin.department.manage` | Settings | No | High | - | Position-grantable |
| `inventory.item.create` | Inventory | No | Medium | - | Position-grantable |
| `inventory.item.read` | Inventory | No | Low | - | Position-grantable |
| `inventory.item.update` | Inventory | No | Medium | inventory.item.read | Position-grantable |
| `inventory.item.deactivate` | Inventory | No | High | inventory.item.read | Position-grantable |
| `inventory.category.manage` | Inventory | No | Medium | inventory.item.read | Position-grantable |
| `inventory.unit.manage` | Inventory | No | Medium | inventory.item.read | Position-grantable |
| `inventory.stock.read` | Inventory | Yes | Low | inventory.item.read | Position-grantable |
| `inventory.transaction.create` | Inventory | Yes | Medium | inventory.stock.read | Position-grantable |
| `inventory.transaction.read` | Inventory | Yes | Low | inventory.stock.read | Position-grantable |
| `inventory.wastage.create` | Inventory | Yes | Medium | inventory.stock.read | Position-grantable |
| `inventory.adjustment.create` | Inventory | Yes | High | inventory.stock.read | Position-grantable |
| `inventory.transfer.create` | Inventory | Yes | Medium | inventory.stock.read | Position-grantable |
| `inventory.reorder_level.update` | Inventory | Yes | Medium | inventory.stock.read | Position-grantable |
| `purchase.request.create` | Purchase | Yes | Medium | purchase.request.read | Position-grantable |
| `purchase.request.read` | Purchase | Yes | Low | - | Position-grantable |
| `purchase.request.approve` | Purchase | Yes | High | purchase.request.read | Position-grantable |
| `purchase.request.cancel` | Purchase | Yes | Medium | purchase.request.read | Position-grantable |
| `purchase.record.create` | Purchase | Yes | Medium | purchase.record.read, vendor.vendor.read | Position-grantable |
| `purchase.record.read` | Purchase | Yes | Low | - | Position-grantable |
| `purchase.record.void` | Purchase | Yes | High | purchase.record.read | Position-grantable |
| `purchase.price_history.read` | Purchase | No | Low | - | Position-grantable |
| `vendor.vendor.create` | Purchase | No | Medium | vendor.vendor.read | Position-grantable |
| `vendor.vendor.read` | Purchase | No | Low | - | Position-grantable |
| `vendor.vendor.update` | Purchase | No | Medium | vendor.vendor.read | Position-grantable |
| `vendor.vendor.deactivate` | Purchase | No | High | vendor.vendor.read | Position-grantable |
| `workforce.employee.create` | Workforce | Yes | Medium | - | Position-grantable; behaviour belongs to the Employee scope (see Out of scope) |
| `workforce.employee.read` | Workforce | Yes | Low | - | Position-grantable; behaviour belongs to the Employee scope (see Out of scope) |
| `workforce.employee.update` | Workforce | Yes | Medium | workforce.employee.read | Position-grantable; behaviour belongs to the Employee scope (see Out of scope) |
| `workforce.employee.account` | Workforce | Yes | Medium | - | Position-grantable; behaviour belongs to the Employee scope (see Out of scope) |
| `workforce.attendance.punch_self` | Workforce | Yes | Medium | - | Position-grantable; behaviour belongs to the Employee scope (see Out of scope) |
| `workforce.attendance.read` | Workforce | Yes | Low | - | Position-grantable; behaviour belongs to the Employee scope (see Out of scope) |
| `workforce.attendance.edit` | Workforce | Yes | High | workforce.attendance.read | Position-grantable; behaviour belongs to the Employee scope (see Out of scope) |
| `workforce.attendance.verify` | Workforce | Yes | Medium | workforce.attendance.read | Position-grantable; behaviour belongs to the Employee scope (see Out of scope) |
| `workforce.break.log_self` | Workforce | Yes | Medium | - | Position-grantable; behaviour belongs to the Employee scope (see Out of scope) |
| `workforce.shift.create` | Workforce | Yes | Medium | workforce.shift.read | Position-grantable; behaviour belongs to the Employee scope (see Out of scope) |
| `workforce.shift.read` | Workforce | Yes | Low | - | Position-grantable; behaviour belongs to the Employee scope (see Out of scope) |
| `workforce.leave.request` | Workforce | Yes | Medium | - | Position-grantable; behaviour belongs to the Employee scope (see Out of scope) |
| `workforce.leave.read` | Workforce | Yes | Low | - | Position-grantable; behaviour belongs to the Employee scope (see Out of scope) |
| `workforce.leave.decide` | Workforce | Yes | High | workforce.leave.read | Position-grantable; behaviour belongs to the Employee scope (see Out of scope) |
| `workforce.salary.read` | Workforce | Yes | High | - | Position-grantable; behaviour belongs to the Employee scope (see Out of scope) |
| `workforce.salary.write` | Workforce | Yes | High | workforce.salary.read | Position-grantable; behaviour belongs to the Employee scope (see Out of scope) |
| `workforce.performance.read` | Workforce | Yes | Low | - | Position-grantable; behaviour belongs to the Employee scope (see Out of scope) |
| `task.task.create` | Tasks | Yes | Medium | - | Position-grantable |
| `task.task.read` | Tasks | Yes | Low | - | Position-grantable |
| `task.task.update_self` | Tasks | Yes | Medium | - | Position-grantable; behaviour belongs to the Employee scope (see Out of scope) |
| `task.task.complete` | Tasks | Yes | Medium | - | Position-grantable; behaviour belongs to the Employee scope (see Out of scope) |
| `task.task.verify` | Tasks | Yes | Medium | task.task.read | Position-grantable |
| `task.task.cancel` | Tasks | Yes | High | task.task.read | Position-grantable |
| `task.template.manage` | Tasks | No | Medium | - | Position-grantable |
| `task.recurrence.manage` | Tasks | No | Medium | - | Position-grantable |
| `task.comment.create` | Tasks | Yes | Medium | - | Position-grantable; behaviour belongs to the Employee scope (see Out of scope) |
| `sales.entry.create` | Sales | Yes | Medium | sales.entry.read | Position-grantable |
| `sales.entry.read` | Sales | Yes | Low | - | Position-grantable |
| `sales.entry.amend` | Sales | Yes | High | sales.entry.read | Position-grantable |
| `sales.entry.unlock` | Sales | Yes | High | sales.entry.read | Position-grantable |
| `analytics.dashboard.read` | Reports | Yes | Low | - | Position-grantable |
| `analytics.sales.read` | Reports | Yes | Low | - | Position-grantable |
| `analytics.consumption.read` | Reports | Yes | Low | - | Position-grantable |
| `analytics.performance.read` | Reports | Yes | Low | - | Position-grantable |
| `analytics.waste.read` | Reports | Yes | Low | - | Position-grantable |
| `analytics.pnl.read` | Reports | Yes | High | - | Position-grantable |
| `analytics.export.create` | Reports | Yes | High | the matching analytics.*.read | Position-grantable |
| `messaging.direct.send` | Messaging | No | Medium | - | Position-grantable |
| `messaging.broadcast.send` | Messaging | Yes | High | messaging.message.read | Position-grantable |
| `messaging.message.read` | Messaging | Yes | Low | - | Position-grantable |
| `notification.own.read` | Account | No | Low | - | Every active account, implicitly (not configurable) |
| `notification.preference.update` | Account | No | Medium | - | Every active account, implicitly (not configurable) |
| `crm.customer.read` | CRM | Yes | Low | - | Position-grantable |
| `crm.game.configure` | CRM | No | Medium | - | Position-grantable |
| `crm.game.publish` | CRM | No | High | crm.game.configure | Position-grantable |
| `crm.reward.define` | CRM | No | Medium | - | Position-grantable |
| `crm.reward.issue` | CRM | No | High | crm.reward.define | Position-grantable |
| `crm.reward.redeem` | CRM | Yes | Medium | crm.customer.read | Position-grantable |
| `crm.analytics.read` | CRM | Yes | Low | - | Position-grantable |

### 8.4 Dependencies (Proposed)

- Nothing is granted automatically. Approving a purchase does not grant creating
  one, exporting does not grant editing, cancelling or voiding stays separate from
  editing.
- When a position baseline or an effective permission set contains an action
  without its "Requires" key, the screen shows a warning beside the action ("Can
  approve purchase requests but cannot see them"). Saving is allowed after the
  warning. The server still checks only the key of each endpoint.
- **Pending P-04:** warn (recommended) or block such combinations.

### 8.5 Keys whose holders change

| Key | Today | Under Amendment 1.3 |
|---|---|---|
| `admin.user.*` (create, read, update, disable, assign_outlet) | Owner, HR, Ops, Store Manager | Owner/Admin only. Not position-grantable. |
| `admin.user.assign_role` | Owner | Replaced by position assignment, Owner/Admin only. Retired once positions exist. |
| `auth.password.reset_other` | Owner, Ops, Store Manager, HR | Owner/Admin only (BR-AC-04). |
| `admin.audit.read` | Owner, Ops | Owner/Admin only. |
| `admin.outlet.manage` | Owner | Owner/Admin only (creating an outlet changes everyone's "All outlets" scope). |
| Owner-only keys such as `sales.entry.unlock`, `analytics.pnl.read`, `crm.game.publish` | Owner role only | Position-grantable, marked High. **Pending P-05:** whether any of them must stay Owner/Admin only. |

## 9. Permission inheritance

### 9.1 Position baselines are grant-only (Proposed, clarifies the brief)

A position either grants a permission or says nothing about it. **A position cannot
deny.** If one position could deny, a user's access would depend on which job titles
they hold in a way nobody can predict, and the union rule (BR-AC-07) would no longer
be a union. The brief's example lists `inventory.adjust = DENY` on Store Manager; in
this model that reads as "Store Manager does not grant it". The result of the example
is the same, because the user's own Deny is what removes it.

### 9.2 Resolution rule (Decision)

```text
inherited(user)  = ⋃ baseline(p) for every ACTIVE position p the user holds
effective(user)  = (inherited(user) ∪ grants(user)) − denies(user)
```

For Owner and Admin: effective = the whole catalogue.

### 9.3 Truth table for one permission

| Some held position grants it | User override | Effective | Shown as |
|---|---|---|---|
| No | Inherit (none) | Not allowed | Not inherited |
| Yes | Inherit (none) | Allowed | Inherited from *Store Manager* |
| No | Grant | Allowed | Granted individually |
| Yes | Grant | Allowed | Granted individually (also inherited) |
| No | Deny | Not allowed | Denied individually |
| Yes | Deny | **Not allowed** | Denied individually (overrides *Store Manager*) |

```mermaid
flowchart TD
  A[Permission requested] --> B{User override?}
  B -- Deny --> X[Not allowed]
  B -- Grant --> Y[Allowed]
  B -- none, Inherit --> C{Any ACTIVE held position<br/>grants it?}
  C -- yes --> Y
  C -- no --> X
```

### 9.4 Worked example from the brief

| Permission (brief identifier → catalogue key) | Store Manager | Inventory Controller | Override | Effective |
|---|---|---|---|---|
| sales.view → `sales.entry.read` | grants | - | - | Allowed (inherited) |
| sales.create → `sales.entry.create` | grants | - | - | Allowed (inherited) |
| inventory.view → `inventory.stock.read` | - | grants | - | Allowed (inherited) |
| inventory.adjust → `inventory.adjustment.create` | - | grants | Deny | **Not allowed** |
| purchase.view → `purchase.request.read` | - | grants | - | Allowed (inherited) |
| reports.sales.view → `analytics.sales.read` | - | - | Grant | Allowed (individual) |

### 9.5 Showing the source

For each effective permission the Owner/Admin screens show one of: *Inherited from
Store Manager, Inventory Controller*; *Granted to this user*; *Denied for this user
(would otherwise come from Store Manager)*. The server returns the sources; the
browser does not compute them.

## 10. Individual user overrides

- Three states per permission and user: **Inherit**, **Grant**, **Deny** (Decision).
  Storage must not be a boolean: the absence of a row is Inherit; a row holds
  `GRANT` or `DENY` (Proposed).
- Overrides belong to the user, not to a position, and survive any position change.
- Setting an override back to Inherit deletes it.
- An override on a key that leaves the catalogue is ignored by the resolver, shown
  to Owner/Admin as "No longer used" and removable; it is never applied to a new key
  with a similar name (Proposed).
- Overrides cannot be set on Owner or Admin (they have everything) or on the
  implicit Account keys.

```mermaid
flowchart LR
  subgraph Before
    I1[Inherited: inventory.adjustment.create]
  end
  D[Deny override] --> R1[Effective: not allowed]
  I1 --> R1
  G[Grant override on analytics.sales.read<br/>no position grants it] --> R2[Effective: allowed]
  R1 -.-> C[Remove Deny, back to Inherit] --> R3[Effective: allowed again]
```

## 11. Module-specific outlet access

### 11.1 Model (Decision; storage Proposed)

For each user and each outlet-scoped module (8.2), Owner/Admin choose one of:

- **All outlets**: a dynamic scope. It always means every outlet that is active
  *now*, including outlets created later (Proposed, recommended; see 11.3).
- **Selected outlets**: an explicit list. New outlets are not added.
- **None**: the module's outlet-scoped actions are unusable.

Positions never carry outlets. Outlets never carry permissions.

Example (Decision):

| Module | Outlet access for `operations_manager` |
|---|---|
| Sales | Saheed Nagar, Patharagadia |
| Inventory | Saheed Nagar |
| Purchase | All outlets |
| Reports | Patharagadia |

The outlet names in the brief are illustrative; the live outlets today are
Patharagadia and Kalinga Nagar.

### 11.2 Decision order on every request

1. Authenticated (valid access token)?
2. Account `ACTIVE`, and the token's access version current?
3. Effective permission for the endpoint's key?
4. The key's module (implicit in the key)?
5. If the key is outlet-scoped: every outlet the request touches is inside the user's
   scope for that module (a transfer touches two)?
6. Business rules of the endpoint (locked sales day, stock cannot go negative, and so on)?

Any failure refuses the request. Owner and Admin pass 3 to 5 automatically.

```mermaid
flowchart TD
  R[Request] --> A1{Valid token?}
  A1 -- no --> E401[401]
  A1 -- yes --> A2{ACTIVE and access<br/>version current?}
  A2 -- no --> E401b[401, client refreshes or is signed out]
  A2 -- yes --> A3{System role?}
  A3 -- OWNER/ADMIN --> P6
  A3 -- none --> A4{Effective permission<br/>for this key?}
  A4 -- no --> E403[403 FORBIDDEN]
  A4 -- yes --> A5{Key outlet-scoped?}
  A5 -- no --> P6
  A5 -- yes --> A6{Every requested outlet in<br/>scope for the key's module?}
  A6 -- no --> E404[404 for a record, 403 for an action on an outlet]
  A6 -- yes --> P6{Protection and<br/>business rules pass?}
  P6 -- no --> E4xx[403 / 409 / 422 as the rule says]
  P6 -- yes --> OK[Handler runs]
```

### 11.3 Edge cases

| Scenario | Behaviour |
|---|---|
| Permission, but no outlet for its module | Action refused (403). Create/Edit User shows: "Sales permissions have no outlets yet." Saving requires an explicit confirmation. |
| Outlet assigned, no permission | Nothing allowed. The outlet assignment is kept and shown as unused. |
| Sales in outlet A, Inventory in outlet B | Sales actions only in A, inventory actions only in B. Lists are filtered per module: the sales list shows only A even though the user "has" B. |
| Request names an outlet outside the scope | Action on an outlet: 403. Reading a record that belongs to such an outlet: 404, so existence is not revealed (Current rule in [chapter 12](12-data-scoping-and-integrity.md)). |
| Outlet id changed in the request body or URL | Same as above. The server never trusts a client-sent outlet list; it reads the user's scope itself. |
| List request with no outlet filter | Server returns only rows inside the module scope. |
| Outlet disabled | Leaves every scope for new writes, including "All outlets". Its history stays readable to users whose scope still lists it or who have All outlets for that module (Proposed; **Pending P-06**). |
| New outlet created, user has All outlets | Included immediately. Creating an outlet is therefore an Owner/Admin action and is audited. |
| New outlet created, user has Selected outlets | Not included until Owner/Admin adds it. |
| Several positions, different outlet needs | Not a conflict: outlets are per user and module, not per position. |
| Outlet access changed while signed in | Takes effect on the next request (14.6). |
| Transfer between outlets | Needs `inventory.transfer.create` and both source and destination in Inventory scope. |

**Pending P-07:** confirm that All outlets is dynamic (recommended) rather than a
snapshot of today's outlets.

## 12. User creation, lifecycle and Owner/Admin protection

### 12.1 Create user workflow (Decision; validation Proposed)

```mermaid
flowchart TD
  S1[Owner/Admin opens User Management] --> S2[Create user]
  S2 --> S3[Username, temporary password]
  S3 --> S4[Pick one or more positions]
  S4 --> S5[System shows combined inherited permissions]
  S5 --> S6[Optional Grant/Deny overrides]
  S6 --> S7[Outlet access per module]
  S7 --> S8[Access summary, with warnings]
  S8 -->|confirm| S9{Server validation}
  S9 -- fails --> S10[Errors shown on the step that caused them,<br/>nothing created]
  S9 -- passes --> S11[Account, positions, overrides,<br/>outlet access, audit rows:<br/>one transaction]
  S11 --> S12[User signs in with the temporary password]
  S12 --> S13[Forced password change]
  S13 --> S14[Dashboard shows only permitted modules]
```

Server validation, all-or-nothing: username format and uniqueness; temporary password
policy (13.2); every position exists and is active; every override key is in the
catalogue and is position-grantable; every outlet exists and is active; every module
named is an outlet-scoped module; no system role in the request; at least one
position or one Grant (**Pending P-08**, recommended). Anything invalid returns 400
or 409 with the field named, and nothing is written.

### 12.2 Lifecycle

```mermaid
stateDiagram-v2
  [*] --> Active_MustChange: created / password reset
  Active_MustChange --> Active: user changes password
  Active --> Active_MustChange: password reset by Owner/Admin
  Active --> Disabled: disable (confirmed, audited)
  Active_MustChange --> Disabled: disable
  Disabled --> Active: reactivate (configuration unchanged)
```

- Disable: refresh tokens revoked, access version bumped, sign-in refused with
  "This account is not active".
- No account is deleted through the dashboard.
- Nobody can disable their own account (self-lockout prevention).
- Owner cannot be disabled by anyone. Admin can be disabled by the Owner only
  (Proposed).

### 12.3 Owner and Admin protection rules (Decision; enforcement Proposed)

Enforced on the server, regardless of what the screen offers:

| Attempt | By | Result |
|---|---|---|
| Disable, delete, demote the Owner | Anyone | 403, audited as a refused protected action |
| Change the Owner's username or password through user management | Admin | 403 |
| Owner changes own password | Owner | Allowed through Change password (needs the current password) |
| Create a second Owner, or assign OWNER/ADMIN through the API | Anyone | 400: system roles are not assignable in the dashboard |
| Transfer ownership | Anyone | Not offered. Out-of-band only (12.4) |
| Admin changes its own system role | Admin | 403 |
| Any operation that would leave zero active Owners | Anyone | Impossible by construction: the Owner cannot be disabled and only one Owner exists (unique constraint, 17) |

Concurrent edits (Owner and Admin editing the same user or position): each edit
carries the record's version; the second save gets 409 "This was changed by someone
else. Reload to see the latest." Protection rules are checked inside the same
transaction, so no ordering of requests can bypass them (Proposed).

### 12.4 Owner recovery and ownership transfer (Proposed procedure)

Used when the Owner has forgotten the password, is locked out for good, or the
business transfers ownership. It is **not** a dashboard feature.

1. The Owner (or, for a transfer, the current and new owner together) asks WideAngle
   in writing. WideAngle confirms identity on a known phone number.
2. A WideAngle engineer runs a server-side recovery script with production database
   access (the same pattern as `provision-initial-users.ts`), which:
   resets the Owner password to a temporary one with must-change set, or for a
   transfer updates the Owner account's username and credentials; clears the lockout;
   revokes the Owner's sessions.
3. The script writes an audit row `access.owner.recovery` with the actor label
   `recovery-script`, the engineer's name, the reason and the ticket reference, and
   never the password.
4. The Owner signs in and changes the password.

**Pending P-09:** confirm the procedure, who at WideAngle may run it, and whether a
second person must approve.

## 13. Authentication and password security

Most of this is the existing system and stays (see [Authentication](13-authentication.md)).

| Topic | Rule | Kind |
|---|---|---|
| Sign-in | One page `/login`, one endpoint `POST /auth/login` for all dashboard accounts | Current |
| Hashing | argon2id, existing `PasswordService` | Current |
| Plaintext | Never stored, logged, audited or shown again. Owner/Admin never see an existing password. | Current + Decision |
| Initial password | Typed by Owner/Admin when creating the account; `password1234` is the agreed example. Shown once on the confirmation screen, then gone. | Decision |
| Hard-coding | The temporary password must not be a constant in source code. | Decision. **Current conflict:** `INITIAL_EMPLOYEE_PASSWORD` in `password.service.ts` (Employee scope) must not be reused for dashboard accounts. |
| Temporary password policy | At least 8 characters; may be a common word such as `password1234` because it is single-use. **Pending P-10.** | Proposed |
| First sign-in | Must change password before any other endpoint answers (server-enforced, `AUTH_PASSWORD_RESET_REQUIRED`) | Current |
| Chosen password policy | At least 10 characters, a letter and a number or symbol, not the username, not on the deny list (`password1234` is on it) | Current |
| Reset | Owner/Admin types a new temporary password (Decision) or uses the existing generated passphrase (**Pending P-11**). Must-change is set; all sessions end. | Decision / Pending |
| Lockout | 5 failed sign-ins lock the account for a short window | Current |
| Rate limit | Per-address failed sign-in limit (`LOGIN_IP_FAILURE_LIMIT`) | Current |
| Tokens | Short-lived access token in memory, rotating refresh token in an http-only cookie | Current |
| Password change | Revokes the user's other sessions | Current |

```mermaid
sequenceDiagram
  participant U as User
  participant W as Web
  participant A as API
  U->>W: username + temporary password
  W->>A: POST /auth/login
  A-->>W: token, mustReset=true
  W->>U: Change password screen (nothing else reachable)
  U->>W: current + new password
  W->>A: POST /auth/change-password
  A->>A: policy check, hash, mustReset=false, revoke other sessions, audit
  A-->>W: new token
  W->>U: Home: first module the user can access
```

```mermaid
sequenceDiagram
  participant O as Owner/Admin
  participant A as API
  participant T as Target user
  O->>A: reset password (target, temporary password, reason)
  A->>A: protection check (target is not Owner unless self-service is refused)
  A->>A: hash, mustReset=true, revoke all sessions, bump access version
  A->>A: audit auth.password.reset_other (no password)
  A-->>O: done (password shown once only if generated)
  T->>A: next request with old token
  A-->>T: 401, signed out
```

## 14. Backend authorization

### 14.1 Principles (Decision)

- Every protected endpoint declares exactly one permission key (Current pattern:
  `@Permissions(...)`).
- The server computes the user's effective permissions and outlet scopes itself.
  Nothing sent by the browser (permission lists, outlet lists, positions) is trusted.
- Frontend hiding is a convenience, never a control.

### 14.2 Guard chain (Current shape, Proposed content)

| Guard | Today | Under Amendment 1.3 |
|---|---|---|
| `JwtAuthGuard` | Verifies the token, enforces must-change | Also compares the token's access version with the user's current one |
| `PermissionsGuard` | Looks the key up in the compiled role matrix | System role bypass, else looks the key up in the user's resolved effective set |
| `OutletGuard` | Turns the role's A/O/S modifier into `req.scope` | Turns the user's outlet access for the key's module into `req.scope` |
| Services and repositories | Filter by `req.scope` | Unchanged pattern |
| Protection checks | n/a | In the user-management service, inside the transaction |

### 14.3 Resolution and caching (Proposed)

The effective permission set and module scopes are resolved from the database once
per user per access version and cached (in-process or Redis) keyed by
`userId:accessVersion`. Any change that affects a user (their positions, overrides,
outlet access, status, password, or a baseline of a position they hold, or a new or
disabled outlet for All-outlets holders) increments their access version.

### 14.4 Examples

- A user without `inventory.adjustment.create` calls `POST /inventory/adjustments`
  directly: 403.
- A user with `inventory.adjustment.create` and Inventory scope = Patharagadia posts
  an adjustment for Kalinga Nagar: 403, and nothing is written.
- The same user opens a stock record of Kalinga Nagar by id: 404.

### 14.5 Error responses (Current conventions)

| Case | Status | Code |
|---|---|---|
| No or expired token | 401 | `AUTH_TOKEN_EXPIRED` / `AUTH_INVALID_CREDENTIALS` |
| Access changed since the token was issued | 401 | `AUTH_PERMISSIONS_STALE` (client refreshes silently) |
| Disabled account | 401 on refresh, 403 on sign-in | `AUTH_ACCOUNT_DISABLED` |
| Must change password | 403 | `AUTH_PASSWORD_RESET_REQUIRED` |
| Permission missing, or action on an out-of-scope outlet | 403 | `COMMON_FORBIDDEN` |
| Record outside scope | 404 | `COMMON_NOT_FOUND` |
| Protected Owner/Admin action | 403 | `COMMON_FORBIDDEN`, message "This account is protected" |

Messages never name the permission key, the missing outlet or the existence of the
record.

### 14.6 When changes take effect (Proposed)

Changes take effect on the user's **next request**: the bumped access version makes
the guard answer `AUTH_PERMISSIONS_STALE`, the web client refreshes once, and the new
token carries the new version. Disable and password reset also revoke refresh tokens,
so the refresh fails and the user is signed out.

**Current gap this closes:** today a disabled user's access token keeps working until
it expires (up to 15 minutes), and permission changes only invalidate tokens when the
compiled role matrix changes.

## 15. Audit logging

### 15.1 Events (Decision; names Proposed)

| Event | Action name | Before/after |
|---|---|---|
| User created | `access.user.create` | after: username, positions, overrides, outlet access (no password) |
| User details changed, including username | `access.user.update` | both |
| User disabled / reactivated | `access.user.disable` / `access.user.reactivate` | status |
| Position assigned / removed | `access.user.position.assign` / `.remove` | position id and name |
| Override set or cleared | `access.user.override.set` / `.clear` | key, old and new state |
| Outlet access changed | `access.user.outlet_scope.update` | module, old and new scope |
| Position created / renamed / archived / reactivated / deleted | `access.position.create` / `.update` / `.archive` / `.reactivate` / `.delete` | both |
| Position baseline changed | `access.position.permissions.update` | keys added and removed, holder count |
| Password reset by Owner/Admin | `auth.password.reset_other` (Current) | reason only |
| Password changed by the user | `auth.password.change` (Current) | none |
| Sign-in success and failure | `auth.login.success` / `auth.login.failure` (Proposed) | username tried, address, no password |
| Refused protected action | `access.protected.refused` | target and attempted change |
| Owner recovery / ownership transfer | `access.owner.recovery` | reason, ticket, engineer |
| Outlet created or disabled | existing admin outlet audit | both |

Every row records actor, target entity, action, before and after where relevant,
time, module and outlet where relevant, address, user agent and the request id
(Current `AuditLog` columns, plus the request id, Proposed). Passwords, temporary
passwords, password hashes and tokens are never written.

```mermaid
flowchart LR
  A[Owner/Admin action] --> S[Service validates and writes the change]
  S --> L[Audit row in the same transaction]
  L --> V[Owner/Admin read it in the audit viewer]
  S -->|transaction fails| N[Neither the change nor the audit row exists]
```

### 15.2 Access and retention

- Only Owner and Admin can read the audit log (`admin.audit.read` becomes Owner/Admin
  only).
- No endpoint updates or deletes audit rows. Pruning follows the existing manual
  annual process described in [Observability and audit](36-observability-and-audit.md).
- **Pending P-12:** retention period for access-control events (recommended: never
  pruned while the account exists).

## 16. UI/UX requirements

General: reuse the existing dashboard shell, components and styles. No new colour
scheme, no nested modals, few badges. Sensitive actions (disable, reset password,
archive position, removing a Deny on a High permission) ask for confirmation. Error
messages say what to fix in plain words. Permission keys are not shown in normal
view; each permission is shown by its plain description, with the key available in a
tooltip for Admin troubleshooting (Proposed).

| Screen | Route (Proposed) | Content |
|---|---|---|
| A. User Management | `/admin/users` (existing route, reworked) | Table: username, positions, status, last sign-in, actions (View, Edit, Reset password, Disable/Reactivate). No permission columns. Search by username or position. |
| B. Create / Edit user | `/admin/users/new`, `/admin/users/[id]` | Five steps or sections: 1 Account details, 2 Positions, 3 Permission customization, 4 Outlet access by module, 5 Summary. Edit opens on the section clicked. |
| C. Position Management | `/admin/positions` (new) | Table: name, users holding it, status, Edit, Permissions. Create position button. |
| D. Position permissions | `/admin/positions/[id]` (new) | Modules as headings; a checkbox per permission with its description; select all / clear per module; High permissions carry a short warning line. Save and Cancel. |
| E. Individual overrides | step 3 of B | Per module, only permissions that matter are listed first. Each row: description, three-way control *Inherit / Grant / Deny*, and the source line ("From Store Manager", "Granted to this user"). Overridden rows are visibly marked. Filter "Show only customized". |
| F. Outlet access | step 4 of B | One row per module that the user has at least one permission in: *All outlets* toggle or outlet chips. Modules without permissions are collapsed. |
| G. Access summary | step 5 of B, and the View page | Positions; modules the user can use; customized permissions; outlet access per module; warnings (permission without outlets, action without its read). |
| H. Ordinary users | everywhere | Navigation shows only modules with at least one effective permission. No access screen of their own. Owner/Admin menus (User Management, Positions, Audit log) are absent. |

Owner and Admin accounts: their detail page shows "Full access: every module, every
outlet" instead of steps 2 to 4, and hides Disable/Reset where protection forbids it.

**Navigation data (Proposed):** the browser needs to know which modules to show. The
API returns the user's effective keys for that purpose only, without sources,
positions or overrides. **Pending P-13:** confirm this satisfies BR-AC-13.

## 17. Database logical model (Proposed, not implemented)

```mermaid
erDiagram
  User ||--o{ UserPosition : holds
  Position ||--o{ UserPosition : "held by"
  Position ||--o{ PositionPermission : baseline
  User ||--o{ UserPermissionOverride : overrides
  User ||--o{ UserModuleOutletAccess : "outlet access"
  UserModuleOutletAccess ||--o{ UserModuleOutlet : "selected outlets"
  Outlet ||--o{ UserModuleOutlet : ""
  User ||--o{ AuditLog : actor
  User ||--o{ RefreshToken : sessions
```

| Entity | Columns (logical) | Constraints and notes |
|---|---|---|
| `User` (exists) | + `systemRole` (OWNER, ADMIN, null), + `accessVersion` int, + `createdById` | Partial unique index: one row with `systemRole = OWNER`. `roleKey` kept until migration completes, then removed. |
| `Position` (new) | id, name, description, status, version, timestamps, createdById | Unique on lower(name) among ACTIVE. Never hard-deleted once assigned. |
| `UserPosition` (new) | userId, positionId, assignedAt, assignedById | PK (userId, positionId). |
| `PositionPermission` (new) | positionId, permissionKey | PK (positionId, permissionKey). Grant-only. |
| `UserPermissionOverride` (new) | userId, permissionKey, effect (GRANT, DENY), setAt, setById | PK (userId, permissionKey). No row = Inherit. |
| `UserModuleOutletAccess` (new) | userId, module, allOutlets boolean | PK (userId, module). |
| `UserModuleOutlet` (new) | userId, module, outletId | PK (userId, module, outletId). Ignored when allOutlets is true. |
| `UserOutlet` (exists) | | Replaced by module access; kept read-only during migration. |
| Permission catalogue | In code (`PERMISSION_KEYS`) | Keys stored as text; the resolver ignores unknown keys. |
| `AuditLog` (exists) | + `requestId` | Append-only. |

Indexes: `UserPosition(positionId)` for "users holding this position" and for
access-version bumps; `UserPermissionOverride(userId)`; `UserModuleOutlet(outletId)`.

**Transition (Proposed, needs P-14):** seed one position per current non-owner role
with that role's current keys; give each existing user that position; turn `A` grants
into All outlets and `O` grants into the user's current `UserOutlet` list for each
module; mark the owner account OWNER; create the ADMIN account by script. Additive
migrations first, removal of `roleKey` last.

## 18. API (Proposed contracts, not implemented)

Existing endpoints that will change are marked **(exists)**. All require Owner or
Admin; none is position-grantable.

| Operation | Method and path | Request | Validation and failures | Audit |
|---|---|---|---|---|
| List users | `GET /admin/users` **(exists)** | search, status, position | - | - |
| Get user with effective access | `GET /admin/users/:id/access` | - | 404 | - |
| Create user | `POST /admin/users` **(exists, body changes)** | username, temporaryPassword, positionIds, overrides, outletAccess; Idempotency-Key | 400 invalid, 409 duplicate username | `access.user.create` |
| Update user details | `PATCH /admin/users/:id` **(exists)** | username, email, version | 403 protected, 409 version | `access.user.update` |
| Set positions | `PUT /admin/users/:id/positions` | positionIds, version | unknown/archived position 400 | assign/remove rows |
| Set overrides | `PUT /admin/users/:id/overrides` | {key: GRANT/DENY}, version | unknown or non-grantable key 400 | set/clear rows |
| Set outlet access | `PUT /admin/users/:id/outlet-access` | {module: all or outletIds}, version | unknown module or inactive outlet 400 | `outlet_scope.update` |
| Disable / reactivate | `POST /admin/users/:id/disable` **(exists)**, `POST /admin/users/:id/reactivate` | reason | self or Owner 403 | disable/reactivate |
| Reset password | `POST /auth/admin/reset-password` **(exists)** | userId, temporaryPassword or generate, reason | Owner target 403, policy 400 | `auth.password.reset_other` |
| Preview effective access | `POST /admin/access/preview` | positions + overrides + outlet access | same validation as create; writes nothing | - |
| Permission catalogue | `GET /admin/permissions` | - | - | - |
| List / create positions | `GET`, `POST /admin/positions` | name, description | 409 duplicate name | `access.position.create` |
| Update / archive / reactivate / delete position | `PATCH /admin/positions/:id`, `POST .../archive`, `POST .../reactivate`, `DELETE /admin/positions/:id` | version | delete when ever assigned 409 | position events |
| Set position baseline | `PUT /admin/positions/:id/permissions` | keys, version | unknown or non-grantable key 400 | `access.position.permissions.update` |
| Audit log | `GET /admin/audit-log` **(exists)** | actor, target, action, date | - | - |

Remove: `POST /admin/users/:id/assign-role` (replaced by positions) and
`POST /admin/users/:id/assign-outlets` (replaced by outlet access) once the new
endpoints exist.

## 19. Edge cases and error handling

| # | Scenario | Expected behaviour | Rule | User sees | Audit |
|---|---|---|---|---|---|
| E-01 | Duplicate username | Nothing created | Unique, case-insensitive | "That username is already taken." | No |
| E-02 | Invalid username | Nothing created | 5.2 | Field message with allowed characters | No |
| E-03 | Disabled user signs in | Refused | Status ACTIVE | "This account is not active." | `auth.login.failure` |
| E-04 | User with no positions | Allowed if it has a Grant (P-08) | 12.1 | Warning on summary | Yes, on create |
| E-05 | User with no effective permission | Can sign in, sees "No modules have been given to this account. Contact the Owner." | 14 | That message | No |
| E-06 | Several positions | Union | 9.2 | Summary lists all | Yes |
| E-07 | Position removed from user | Loses what only it gave | 7.2 | Summary updates | Yes |
| E-08 | Disabling the Owner | Refused | 12.3 | "This account is protected." | `access.protected.refused` |
| E-09 | User disabled while signed in | Next request 401, refresh refused, signed out | 14.6 | Sign-in page with "not active" on retry | Yes |
| E-10 | Password reset while signed in | Same as E-09; must change on next sign-in | 13 | Sign-in page | Yes |
| E-11 | Position created with no permissions | Allowed; warning "This position gives no access" | 6 | Warning | Yes |
| E-12 | Position with no users | Allowed; can be deleted if never assigned | 6.3 | - | Yes |
| E-13 | Baseline changed while holders are signed in | Each holder's next request refreshes | 14.6 | Nothing, or a module disappears | Yes |
| E-14 | Position archived while assigned | Contributes nothing; holders listed in confirmation | 6.3 | Confirmation dialog | Yes |
| E-15 | Position deleted with history | Not allowed once assigned; archive instead | 6.3 | "This position has been used. Archive it instead." | - |
| E-16 | Same permission from several positions | Granted once | 9.2 | Source lists all positions | - |
| E-17 | Different outlet needs across positions | Not a conflict | 11 | - | - |
| E-18 | Deny vs inherited grant | Deny wins | 9.3 | "Denied for this user (would come from X)" | Yes |
| E-19 | Grant with no inherited source | Allowed | 9.3 | "Granted to this user" | Yes |
| E-20 | Baseline permission removed | Holders lose it unless Granted individually | 9.2 | - | Yes |
| E-21 | Catalogue changes (key added) | Nobody holds it until given | 8.1 | New row unchecked | - |
| E-22 | Unknown or deprecated key in storage | Ignored by the resolver; shown as "No longer used" | 10 | Removable row | On removal |
| E-23 | Direct API call without permission | 403 | 14 | Generic message | No (Proposed: counted in logs) |
| E-24 | Permission, no outlet for its module | Action refused | 11.3 | Warning when configuring | - |
| E-25 | Outlet access, no permission | Nothing allowed | 11.3 | Shown as unused | - |
| E-26 | New outlet, All outlets | Included | 11.1 | - | Outlet create audited |
| E-27 | New outlet, Selected outlets | Not included | 11.1 | - | - |
| E-28 | Outlet disabled | Out of all scopes for writes | 11.3 | Outlet greyed in pickers | Yes |
| E-29 | Outlet id tampered | 403/404 | 11.3 | Generic message | No |
| E-30 | Admin disables or demotes the Owner | Refused | 12.3 | "This account is protected." | Yes |
| E-31 | Admin attempts an ownership transfer | No endpoint; any attempt through user update refused | 12.3 | - | Yes |
| E-32 | Owner locked out or forgot password | Recovery procedure | 12.4 | - | `access.owner.recovery` |
| E-33 | Owner and Admin save the same record | Second save 409 | 12.3 | "Changed by someone else. Reload." | First save only |
| E-34 | Admin edits protected Owner attributes | Refused | 12.3 | "This account is protected." | Yes |
| E-35 | Owner tries to disable self | Refused | 12.2 | "You cannot disable your own account." | Yes |
| E-36 | Override on Owner/Admin | Refused | 10 | Not offered | - |
| E-37 | Temporary password reused as the new one | Refused | 13 | "Choose a different password." | - |

## 20. Security requirements

1. All authorization is on the server; the browser is never a source of permissions
   or outlets.
2. Deny beats any inherited grant; system-role bypass applies only to OWNER and ADMIN.
3. Owner protection and Admin limits are checked inside the write transaction.
4. Exactly one OWNER, enforced by a database constraint.
5. No plaintext or temporary password in storage, logs, audit or error messages.
6. Temporary password is single use: must-change is enforced on every endpoint except
   change password, sign-out and session restore.
7. Any access change ends the old authorization on the next request.
8. Out-of-scope records return 404; error messages do not reveal keys, outlets or
   record existence.
9. User Management, Positions and the audit log are Owner/Admin only, on the server.
10. Every access-control change is audited in the same transaction as the change.

## 21. Diagram index

| # | Diagram | Section |
|---|---|---|
| 1 | Overall access architecture | 3 |
| 2 | OWNER/ADMIN relationship and limits | 3, 4 (tables) |
| 3 | User creation workflow | 12.1 |
| 4 | Multiple positions (union) | 7.1 |
| 5 | Permission resolution | 9.3 |
| 6 | Grant/Deny overrides | 10 |
| 7 | Module outlet access / authorization flow | 11.2 |
| 8 | Login and forced password change | 13 |
| 9 | Password reset | 13 |
| 10 | Baseline update impact | 7.2 table, 14.6 |
| 11 | Disable and reactivate lifecycle | 12.2 |
| 12 | Backend authorization decision flow | 11.2 |
| 13 | Audit write | 15.1 |

The diagrams use Mermaid. GitHub renders them; the mdBook build shows them as code
until the `mdbook-mermaid` preprocessor is added (not done, documentation only).

## 22. Acceptance criteria

All are testable through the API, and the UI ones also through the browser.

| ID | Criterion | Covers |
|---|---|---|
| AC-01 | The database holds at most one account with system role OWNER; creating a second is refused by the API and by the database. | BR-AC-02 |
| AC-02 | An ADMIN account can call every endpoint in the catalogue at every outlet, and is refused (403) when disabling, demoting, renaming or resetting the Owner. | BR-AC-03 |
| AC-03 | Owner and Admin create a user with a unique username; a duplicate in any letter case returns 409 and creates nothing. | BR-AC-04, E-01 |
| AC-04 | A user can be given two or more positions; the API returns all of them. | BR-AC-06 |
| AC-05 | One position can be given to two or more users. | BR-AC-06 |
| AC-06 | Effective permissions equal the union of the active held positions' baselines when no overrides exist. | BR-AC-07 |
| AC-07 | A Deny override removes a permission granted by any number of held positions; the endpoint returns 403. | BR-AC-08, E-18 |
| AC-08 | A Grant override allows a permission no held position grants. | BR-AC-08, E-19 |
| AC-09 | A user can be given different outlets for Sales and Inventory, and each module's endpoints honour only its own list. | BR-AC-09 |
| AC-10 | With the permission but without the outlet, an action on that outlet returns 403 and reading its record returns 404. | BR-AC-11, E-29 |
| AC-11 | A disabled account cannot sign in, and its existing token is refused on the next request. | BR-AC-14, E-09 |
| AC-12 | After creation or reset, every endpoint except change password, sign-out and session restore returns `AUTH_PASSWORD_RESET_REQUIRED` until the password is changed. | BR-AC-12 |
| AC-13 | No screen or endpoint shows an ordinary user their positions, overrides or permission sources; their navigation shows only usable modules. | BR-AC-13 |
| AC-14 | Owner and Admin can create, rename, configure and archive positions; ordinary users get 403 on every position endpoint. | BR-AC-05 |
| AC-15 | Changing a baseline changes every holder's effective permissions on their next request, and leaves every override unchanged. | BR-AC-07, E-13 |
| AC-16 | Every event in 15.1 writes one audit row with actor, target, before/after and request id, and no row contains a password or token. | BR-AC-15 |
| AC-17 | Removing one of three positions that grant the same key leaves the key granted. | E-16 |
| AC-18 | Archiving a held position removes its contribution; reactivating restores it. | E-14 |
| AC-19 | Deleting a position that was ever assigned returns 409. | E-15 |
| AC-20 | A new outlet is in scope at once for All-outlets holders and not for Selected-outlets holders. | E-26, E-27 |
| AC-21 | A disabled outlet accepts no writes from anyone in any module. | E-28 |
| AC-22 | An override on an unknown key, an unknown position or an inactive outlet is refused with 400 and nothing is written. | 12.1 |
| AC-23 | Nobody can disable their own account; the Owner cannot be disabled by anyone. | E-08, E-35 |
| AC-24 | Two concurrent saves of the same user or position: one succeeds, the other gets 409. | E-33 |
| AC-25 | No API accepts OWNER or ADMIN as an assignable value. | 12.3 |
| AC-26 | A user who signs in with no effective permission sees the "No modules" message and can sign out. | E-05 |
| AC-27 | Error responses for permission and scope failures do not contain permission keys or outlet ids. | 14.5 |
| AC-28 | The audit log is readable by Owner and Admin only. | 15.2 |
| AC-29 | The temporary password is not present in source code, logs or audit rows (code search and log inspection). | 13 |
| AC-30 | A permission change made while the user is signed in takes effect on their next request without signing them out; disable and reset sign them out. | 14.6 |

## 23. Assumptions and pending decisions

| ID | Question | Recommendation |
|---|---|---|
| P-01 | How many ADMIN accounts | Exactly one, created by script |
| P-02 | Add a display name to accounts | Optional field, not required |
| P-03 | Archive a position while it has holders | Allow with warning listing holders |
| P-04 | Missing "Requires" permission: warn or block | Warn |
| P-05 | Must any of `sales.entry.unlock`, `analytics.pnl.read`, `crm.game.publish`, `purchase.record.void`, `workforce.salary.*` stay Owner/Admin only | Decide per key; position-grantable by default |
| P-06 | Who can read a disabled outlet's history | Users whose module scope includes it, or All outlets |
| P-07 | Is All outlets dynamic | Yes |
| P-08 | Must a new user have at least one position or Grant | Yes |
| P-09 | Owner recovery: who runs it, second approver | WideAngle lead engineer, Owner's written request |
| P-10 | Temporary password minimum rule | At least 8 characters, any content |
| P-11 | Reset: typed temporary password or generated | Typed by Owner/Admin, with a "Generate" button |
| P-12 | Retention of access-control audit rows | Not pruned while the account exists |
| P-13 | Sending effective keys to the browser for navigation | Acceptable |
| P-14 | Transition of today's 9 roles and 13 role-named accounts | Seed one position per role, as in 17 |
| P-15 | What replaces `SELF`-scoped permissions (punch, own leave, own tasks) for dashboard accounts | Decided with the Employee scope |
| P-16 | What the shared counter login becomes | An ordinary dashboard account with a Counter position |

Assumptions: the permission catalogue stays code-defined (8.1); one database serves
all users; outlet ids are UUIDs as today.

## 24. Out of scope

- Employee Management: employee records, BMEMP usernames, employee logins created
  with employee records, employee eligibility, attendance, breaks, shifts, leave,
  salary, performance, and task assignment to employees.
- These remain documented as they are in [chapter 18](18-employees-attendance-shifts.md),
  [chapter 19](19-leave-and-salary.md), [chapter 20](20-tasks-checklists-audits.md) and
  the [Amendment 1.2 identity analysis](../docs/identity/employee-identity-and-dashboard-accounts.md).
  The code for them is untouched.
- **Under this amendment, employee eligibility is not a condition for any dashboard
  permission**, an employee record is not a dashboard account, and creating a
  dashboard user never creates an employee record (and the reverse).
- **Current conflict (recorded, not resolved here):** the Amendment 1.2 build creates a
  login when an employee is added, and `workforce.*`, `task.*` self-service keys are
  checked against the caller's employee link. How employees sign in, and how those
  keys map to dashboard users, is decided by the separate Employee scope (P-15).
- Multi-factor authentication, single sign-on, email-based password reset.

## 25. Change history

| Version | Date | Change |
|---|---|---|
| 1.3 draft | 28 November 2026 | New chapter. Replaces the nine-role model as the target design; separates Employee Management from dashboard access. |
| 1.3 build | 28 November 2026 | Implemented on an isolated database; section 26 added. |

## 26. Implementation status (28 November 2026)

Built and tested on an isolated database. **Not deployed.** The migration below has
not been applied to the live database and the conversion script has not been run there.

### 26.1 What exists

| Area | Where |
|---|---|
| Migration `20261128000000_access_control` (additive): `SystemRole`, `PositionStatus`, `OverrideEffect`, `AccessModule` enums; `User.systemRole`, `accessManaged`, `accessVersion`, `createdById`; `roleKey` made nullable; partial unique index `User_single_owner`; tables `Position`, `UserPosition`, `PositionPermission`, `UserPermissionOverride`, `UserModuleAccess`, `UserModuleOutlet`. The one existing OWNER-role account is marked OWNER only if exactly one exists. | `apps/api/prisma/migrations/20261128000000_access_control` |
| Permission catalogue metadata (module, outlet-scoped, holder, sensitivity, label, requires) and request schemas | `packages/shared/src/access.ts` |
| The resolver, a pure function: union of active position baselines, plus Grants, minus Denies; module outlet access; system-role bypass | `apps/api/src/common/access/resolve.ts` |
| `AccessService`: loads, resolves and caches per user and access version; `bump` in the write transaction, `forget` after commit | `apps/api/src/common/access/access.service.ts` |
| Guards: `JwtAuthGuard` checks status and access version on every request; `PermissionsGuard` and `OutletGuard` read only the resolved grants; outlet scope per permission's module; disabled outlets never in scope | `apps/api/src/common/guards/*` |
| User Management API: list, get, create, update details, set access (positions + overrides + outlet access with a version), disable, reactivate, effective access with sources, preview | `apps/api/src/modules/admin/access.controller.ts`, `users.service.ts` |
| Positions API: list, get with holders, create, rename, set baseline (version), archive, reactivate, delete (only if never assigned) | `positions.service.ts` |
| Password reset: Owner/Admin only, typed temporary password or generated, sessions revoked, version bumped; the Owner is refused | `auth.service.ts` |
| Scripts, dry run by default: `convert-access-control.ts` (nine roles to positions), `system-accounts.ts create-admin` and `recover-owner` | `apps/api/prisma/` |
| Screens: User Management, Create user (five steps), user detail (summary, positions, permissions, outlet access, account), Positions, Position detail | `apps/web/app/(app)/admin/{users,positions}`, `features/admin/access-*.tsx` |
| Browser permissions come from `/auth/me` (server-resolved), never from the role table | `apps/web/lib/auth.tsx` |

### 26.2 Transition bridge

Accounts created before this build keep `accessManaged = false` and are authorized by
their old role **minus every Owner/Admin-only permission**, until
`convert-access-control.ts --apply` moves them. A converted or newly created account is
never authorized by `roleKey` again. An unconverted account with the old OWNER role and
no `systemRole` keeps full access (it is not given the OWNER identity or protection);
the migration marks the real Owner. Removal of `roleKey` and `UserOutlet` is a later
step, after conversion in every environment.

### 26.3 Where the build differs from sections 1 to 25

| Section | Difference |
|---|---|
| 18 | One `PUT /admin/users/:id/access` replaces the three separate positions, overrides and outlet-access endpoints, so one save is one transaction and one version check. `assign-role` and `assign-outlets` are removed. |
| 15.1 | Audit names: `access.user.create`, `.update`, `.disable`, `.reactivate`, `access.user.positions.update`, `.overrides.update`, `.outlet_scope.update` (one row per changed facet), `access.position.create`, `.update`, `.permissions.update`, `.archive`, `.reactivate`, `.delete`, `access.protected.refused`, `access.owner.recovery`, `access.admin.create`, `access.user.convert`. **Not built:** `auth.login.success/failure` audit rows and a request id column on `AuditLog`. |
| 14.6 | Cache: 60 seconds in Redis (or the in-process fallback), deleted on every change and re-read when a token is newer than the cached version. |
| 11.3 | A disabled outlet is out of every scope for reads and writes alike (P-06 not decided, so the stricter rule is used). |
| 10 | Self rows: an account not granted attendance, shift, leave or task reads still sees its own rows (P-15), unconverted accounts included. |
| 4 | Admin cannot manage another Admin; only the Owner disables or reactivates the Admin. |
| 16 | The dashboard variant follows permissions: Owner/Admin get the owner dashboard; anyone with sales reports gets the outlet dashboard (an unconverted HR account now sees the outlet dashboard, which shows the sales it could already read in reports). |

### 26.4 Defaults used for pending decisions (change them in one place each)

| ID | Default built |
|---|---|
| P-01 | `system-accounts.ts create-admin` refuses a second Admin |
| P-03 | Archive allowed with holders, listed in the confirmation |
| P-04 | Warn (summary step), never block |
| P-05 | High permissions are position-grantable |
| P-07 | All outlets is dynamic (a flag, not a list) |
| P-08 | A new user needs a position or a Grant |
| P-10 | Temporary password: 8 to 128 characters |
| P-11 | Typed by Owner/Admin, or generated if left empty |
| P-13 | `/auth/me` returns the effective keys and their scope letter only |
| P-14 | One position per old role, named after it |

### 26.5 Known limitations

- **Notifications** are still routed by `roleKey`. Converted accounts keep their old
  `roleKey`, so they keep receiving them; accounts created in User Management have none
  and receive no role-routed notifications until routing moves to permissions (**P-17**).
- Employee logins (Amendment 1.2) are still created as unconverted accounts by the
  employee module (Employee scope, untouched).
- A role-change or password-reset made by a script takes effect immediately when the
  script can reach Redis; otherwise within 60 seconds.
- Not tested against the live database, on a real device, or with more than one API replica.

### 26.6 Tests

| Suite | Result |
|---|---|
| `test/access-resolve.test.ts` (resolver, outlet scope, system roles, legacy, conversion equivalence) | 24 passed |
| `test/access-control.e2e.test.ts` (positions, module outlet isolation, changes on the next request, archive, concurrency, disabled and new outlets, Owner/Admin protection, disable and reset, no secrets in audit) | 22 passed |
| `test/admin.e2e.test.ts` (rewritten user administration) | passed |
| Whole API suite, after converting the isolated database | 447 passed, 11 skipped, 9 failed: all in `notifications.e2e`, caused by the test database clock running about two minutes behind; with the time margin widened 14 of 15 pass, and the remaining one is the low-stock digest test that failed before this work |
| API typecheck, lint, build; Prisma validate; web typecheck, lint, unit tests (25), production build | passed |
| Browser (isolated stack) | Owner: positions list, create user in five steps with a Deny and per-module outlets, summary from the server; new user: forced password change, no Admin menu, `/admin/users` refused with 403; phone width without horizontal scroll |
