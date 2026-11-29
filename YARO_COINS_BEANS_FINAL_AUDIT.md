# YARO — Complete Coins & Beans Final Read-Only Audit Report

**Date**: November 23, 2026  
**Audit Scope**: Complete YARO Ecosystem (`YaroServer`, `YaroApp`, `YaroAdmin`, `YaroAppManagement`, `Greedy King Backend`, `Greedy King Cocos Frontend`)  
**Lead Auditor**: Senior FinTech Backend Architect & React Native Code Auditor (DeepMind Antigravity)  
**Execution Mode**: STRICT READ-ONLY AUDIT (Zero mutations, zero writes, zero deployments)  

---

## 1. Executive Summary

Following the successful production Compare-And-Set (CAS) normalization of QA account `1000000002` on `yaro_live.users`, an independent read-only audit of the entire codebase and live runtime architecture was performed. 

The audit focused on the strict separation of **Spending Coins** (purchased/game currency) and **Creator Beans** (earned host revenue).

### Key Findings Summary:
- **Authoritative Database Mapping**: Confirmed. MongoDB `User.diamonds` is the authoritative source for Spending Coins, and `User.coins` is the authoritative source for Creator Beans.
- **Greedy King Integration**: Fully compliant. Bets and payouts route strictly through Spending Coins (`User.diamonds`). Beans are completely blocked from game wagering.
- **Identified Deficiencies**:
  - **1 Critical Backend Dual-Persistence Defect**: In `gift.service.ts`, `billing.service.ts`, and `coins.service.ts`, earnings updates use `{ $inc: { coins: x, beans: x } }`. Because `beans` is a Mongoose virtual and not a persisted schema field, this introduces dual-sync drift and attempts to create a secondary persisted field in MongoDB.
  - **1 Critical Currency Swapping Bug in Gift Balance Helper**: `GiftService.getUserCoinsBalance` in `gift.service.ts:375` resolves `user.coins ?? user.diamonds` on a `.lean()` document. Because `user.coins` in MongoDB stores Creator Beans, hosts with Beans will report their Beans balance as their available spending Coins.
  - **2 High React Native Client Balance Check Bugs**:
    - `ExchangeCoins.js:52` validates `(user?.coins || 0) < pack.coins` (checking Spending Coins instead of Beans) before converting Beans to Coins.
    - `Withdrawal.js:59` sets `payoutBalance = economyBucket ? economyBucket.earnedBeans : (user?.coins || 0)` (falling back to Spending Coins instead of Beans) in direct withdrawal flows.
  - **1 Medium UI Mapping Defect**: `Earning.js` displays `user?.coins` under the "Available Beans" label instead of `user?.beans`.

---

## 2. Project-by-Project Audit

### A. `YaroServer` (Core Backend API)
- **User Model (`src/models/user.model.ts`)**:
  - `diamonds`: Authoritative spending balance (`min: 0, default: 5`).
  - `coins`: Authoritative creator earnings balance (`min: 0, default: 0`).
  - `toJSON` and `toObject` transform: maps `ret.coins = spending`, `ret.beans = earnings`, `ret.diamonds = spending`.
  - Virtual getter `beans` returns `this.coins`.
- **Payment Controller (`src/controllers/paymentController.ts`)**:
  - In-App Purchases (IAP) credit `diamonds` atomically via `{ $inc: { diamonds: productConfig.diamonds } }`. Beans (`coins`) are never credited on recharge.
- **Withdrawal Controller (`src/controllers/withdrawalController.ts`)**:
  - Withdrawal checks `user.coins >= coinsRequired` and deducts `user.coins`. On admin rejection, refunds `{ $inc: { coins: withdrawal.coinsDeducted } }`. Spending balance (`diamonds`) is never touched.
- **Conversion Controller (`src/controllers/userController.ts:1417`)**:
  - `exchangeCoinsToDiamonds`: Atomically decrements `coins` (Beans) and increments `diamonds` (Spending Coins) using a strict single-document atomic update `{ $inc: { coins: -coinsNum, diamonds: coinYield } }`.
- **Internal Wallet Service (`src/modules/internalWallet/internalWallet.service.ts`)**:
  - Handles game debits and credits on `diamonds` only. Dispatches `balanceUpdated` websocket event with explicit `{ coins, beans, diamonds, totalBalance }`.

### B. `YaroApp` (React Native CLI Client)
- **`src/screens/user/Wallet.js`**:
  - Correctly bifurcated into "Coins" and "Beans" tabs.
  - Coins tab displays `user?.coins || user?.diamonds || 0`.
  - Beans tab displays `user?.beans || 0` with a 200 Beans = ₹1 calculator.
  - Exchange action validates `(user?.beans || 0) < requiredBeans`.
- **`src/screens/user/ExchangeCoins.js`**:
  - Contains **Finding 2.1**: line 52 checks `(user?.coins || 0) < pack.coins` instead of `user?.beans`.
- **`src/screens/user/Withdrawal.js`**:
  - Contains **Finding 2.2**: line 59 reads `user?.coins` instead of `user?.beans` when `economyBucket` is absent.
- **`src/screens/user/Earning.js`**:
  - Contains **Finding 2.3**: reads `user?.coins` to display "Available Beans" instead of `user?.beans`.
- **`src/screens/user/Me.js`**:
  - Fully compliant. Line 707 displays `user?.coins` as "Coins", line 740 displays `user?.beans` as "My Beans".
- **`src/components/gift/hooks/useGiftBalance.js`**:
  - Fully compliant. Reads `profile.coins ?? profile.diamonds ?? 0` and listens to `balanceUpdated` socket events.

### C. Greedy King Backend (`D:\YaroGameServer`)
- **`src/wallet/gameWallet.service.ts`**:
  - Authoritatively calls `YaroServer` REST endpoints:
    - Balance: `GET /api/v1/internal/wallet/balance/:userId`
    - Debit: `POST /api/v1/internal/wallet/debit`
    - Credit: `POST /api/v1/internal/wallet/credit`
  - Uses `coins` exclusively (which routes to `User.diamonds` on `YaroServer`).
  - Beans are completely excluded from game wagering and payouts.
  - Robust idempotency keys (`bet_${gameId}_r${roundId}...`, `win_${gameId}_r${roundId}...`) prevent duplicate debits and credits.

### D. Greedy King Cocos Frontend (`D:\Cocos\Projects\GreedyBaby`)
- **`assets/scripts/GameManager.ts` & `UIController.ts`**:
  - Displays `Coins` (💰 / 🪙) throughout.
  - Player balance displays `_balance` updated via `AUTH_SUCCESS`, `BALANCE_UPDATE`, and round payout messages.
  - Zero references to Beans or withdrawal currency.

### E. `YaroAdmin` & `YaroAppManagement`
- **Store & Mall Pricing**: Configured in Spending Coins / Diamonds.
- **Beans Plans (`/plans/beans`)**: Configures conversion tiers from Beans to Coins.
- **Agency & Host Reports**: Tracks Beans earned and salary calculations.

---

## 3. Correct Currency Mapping

| Layer / Interface | Spending Currency (Coins) | Creator Earnings (Beans) | Legacy Alias |
| :--- | :--- | :--- | :--- |
| **MongoDB `users` Document** | **`User.diamonds`** | **`User.coins`** | N/A |
| **API Response Body (`user.*`)** | **`user.coins`** | **`user.beans`** | `user.diamonds` |
| **WebSocket `balanceUpdated`** | `data.coins` | `data.beans` | `data.diamonds` |
| **Game Backend (Greedy King)** | `coins` (routes to `User.diamonds`) | *STRICTLY PROHIBITED* | N/A |
| **App Recharge Screen** | Purchases `Coins` | N/A | Displays Coins |
| **App Withdrawal Screen** | N/A | Withdraws `Beans` | N/A |
| **App Exchange Screen** | Credits `Coins` | Debits `Beans` | N/A |

---

## 4. Incorrect Mapping Locations (Detailed Code Audit)

### Finding 1: Dual-Persistence Sync in Gift Service
- **File**: `E:\All In One\voice call Club\YaroServer\src\gift\gift.service.ts`
- **Line**: 551
- **Actual Code**:
  ```typescript
  const updatedRec = await User.findByIdAndUpdate(
    rec._id,
    { $inc: { beans: perReceiverEarning, coins: perReceiverEarning } },
    { new: true }
  ).select('_id coins diamonds beans').lean();
  ```
- **Expected Behavior**: Only the authoritative field `coins` should be incremented: `{ $inc: { coins: perReceiverEarning } }`.
- **Risk**: Creates an untracked, redundant `beans` field in the MongoDB document, violating single-field authority.
- **Recommended Fix**: Remove `beans: perReceiverEarning` from `$inc`.

### Finding 2: Dual-Persistence Sync in Billing Service
- **File**: `E:\All In One\voice call Club\YaroServer\src\services\billing.service.ts`
- **Line**: 400
- **Actual Code**:
  ```typescript
  if (!pinnedEconomy && hostEarning > 0 && !startMeta?.hostEarningsCredited) {
      await User.findByIdAndUpdate(
          transaction.hostId,
          { $inc: { coins: hostEarning, beans: hostEarning } },
          { session }
      );
  }
  ```
- **Expected Behavior**: Only the authoritative field `coins` should be incremented: `{ $inc: { coins: hostEarning } }`.
- **Risk**: Persists an unmanaged secondary balance field in MongoDB.
- **Recommended Fix**: Remove `beans: hostEarning` from `$inc`.

### Finding 3: Dual-Persistence Sync in Coins Service
- **File**: `E:\All In One\voice call Club\YaroServer\src\services\coins.service.ts`
- **Line**: 29
- **Actual Code**:
  ```typescript
  case 'earn':
    targetField = 'coins';
    updateObject = { $inc: { coins: amount, beans: amount } };
    break;
  ```
- **Expected Behavior**: `{ $inc: { coins: amount } }`.
- **Risk**: Dual balance divergence.
- **Recommended Fix**: Change `$inc` to `{ coins: amount }`.

### Finding 4: Inverted Fallback in Gift Balance Helper
- **File**: `E:\All In One\voice call Club\YaroServer\src\gift\gift.service.ts`
- **Lines**: 372–376
- **Actual Code**:
  ```typescript
  static async getUserCoinsBalance(userId: string | Types.ObjectId): Promise<number> {
    const user = await User.findById(userId).select('diamonds coins').lean();
    if (!user) return 0;
    return Math.max(0, Number(user.coins ?? user.diamonds ?? 0));
  }
  ```
- **Expected Behavior**: Because `user.coins` in MongoDB stores Creator Beans, querying `.lean()` returns `user.coins` as Beans. Evaluating `user.coins ?? user.diamonds` returns the user's **Beans** instead of their **Coins** whenever `user.coins` is set!
- **Risk**: Hosts sending gifts have their balance checked against Creator Beans or receive erroneous socket notifications.
- **Recommended Fix**: Return `Math.max(0, Number(user.diamonds ?? 0))`.

### Finding 5: Client-Side Currency Check Inversion in ExchangeCoins
- **File**: `D:\YaroApp\src\screens\user\ExchangeCoins.js`
- **Line**: 52
- **Actual Code**:
  ```javascript
  const handleExchange = async (pack) => {
    if ((user?.coins || 0) < pack.coins) {
      AlertService.show('Insufficient Beans', 'You do not have enough Beans to exchange for this package.');
      return;
    }
  ```
- **Expected Behavior**: Must check `user?.beans`. In the API contract, `user.coins` is Spending Coins.
- **Risk**: Creators with high Beans but low Coins are blocked from converting Beans into Coins.
- **Recommended Fix**: Change `user?.coins` to `user?.beans`.

### Finding 6: Client-Side Payout Balance Fallback in Withdrawal
- **File**: `D:\YaroApp\src\screens\user\Withdrawal.js`
- **Line**: 59
- **Actual Code**:
  ```javascript
  const payoutBalance = economyBucket ? economyBucket.earnedBeans : (user?.coins || 0);
  ```
- **Expected Behavior**: Direct withdrawal must check `user?.beans`.
- **Risk**: Hosts with 0 Coins and 50,000 Beans see ₹0 available and get "Insufficient Balance" errors.
- **Recommended Fix**: Change `user?.coins` to `user?.beans`.

### Finding 7: UI Display Inversion in Earning Screen
- **File**: `D:\YaroApp\src\screens\user\Earning.js`
- **Lines**: 73, 180, 184
- **Actual Code**:
  ```javascript
  73:  const coins = user?.coins || 0; return (coins / COIN_TO_INR_RATIO).toFixed(2);
  180: <Text style={styles.coinBalance}>{formatCompactBalance(user?.coins || 0)}</Text>
  184: <Text style={styles.conversionValue}>₹ {formatCompactBalance((user?.coins || 0) / COIN_TO_INR_RATIO)}</Text>
  ```
- **Expected Behavior**: The screen is titled "Available Beans" and displays the beans icon, but binds to `user?.coins` (Spending Coins).
- **Risk**: Users see their Spending Coins balance and value instead of their earned Beans balance.
- **Recommended Fix**: Change all three occurrences of `user?.coins` to `user?.beans`.

---

## 5. Duplicate Synchronization Risks

The audit confirmed that MongoDB triggers, background crons, or replication scripts are **NOT** synchronizing `diamonds` and `coins`. 

However, an active code-level risk exists:
- Updating both `{ coins: amount, beans: amount }` in `$inc` operations creates an unindexed physical BSON field `beans` on documents updated after the change.
- In MongoDB, this causes document schema inconsistency where some documents have `{ diamonds, coins }` and others have `{ diamonds, coins, beans }`.
- **Verdict**: Dual-field incrementing must be removed immediately to protect single-field database authority.

---

## 6. API Contract Audit

| Endpoint | Method | Response Payload Field | Source Field in DB | Status |
| :--- | :---: | :--- | :--- | :---: |
| `/api/v1/user/profile` | `GET` | `user.coins` | `User.diamonds` | **PASS** |
| `/api/v1/user/profile` | `GET` | `user.beans` | `User.coins` | **PASS** |
| `/api/v1/user/profile` | `GET` | `user.diamonds` | `User.diamonds` | **PASS** |
| `/api/v1/internal/wallet/balance/:userId` | `GET` | `coins` | `User.diamonds` | **PASS** |
| `/api/v1/internal/wallet/balance/:userId` | `GET` | `beans` | `User.coins` | **PASS** |
| `/api/v1/payment/verify-google-purchase` | `POST` | `coins` | `User.diamonds` | **PASS** |
| `/api/v1/user/exchange` | `POST` | `coins` (Spending), `beans` (Remaining) | `User.diamonds`, `User.coins` | **PASS** |
| `balanceUpdated` (Socket) | `EMIT` | `coins`, `beans`, `diamonds`, `totalBalance` | Mapped correctly | **PASS** |

---

## 7. Transaction Ledger Audit

All financial mutations are supported by double-entry or immutable ledger records:
1. **`coinstransactions`**:
   - Records all gift debits (`type: 'gift_send'`), call charges (`type: 'call_billing'`), and game operations (`type: 'game_bet'`, `type: 'game_win'`).
   - Fields: `coinsSpent` (Spending Coins debited), `coinsEarned` (Spending Coins credited or Beans earned).
2. **`gametransactions`**:
   - Records every Greedy King round transaction with `idempotencyKey`, `roundId`, `betTarget`, `amount`, `balanceBefore`, and `balanceAfter`.
3. **`RechargeHistory`**:
   - Records Google Play recharges (`RechargeType.GOOGLE_PLAY`) and Beans-to-Coins conversions (`RechargeType.OFFLINE`).
4. **`Withdrawal`**:
   - Records host cashout requests (`status: PENDING | APPROVED | REJECTED`), recording `coinsDeducted` (Beans held) and INR bank details.

---

## 8. Greedy King Wallet API Audit

- **Wagering Isolation**: Verified. `D:\YaroGameServer\src\wallet\gameWallet.service.ts` exclusively calls `/api/v1/internal/wallet/debit` with parameter `amount`.
- **YaroServer Internal Wallet Bridge**:
  ```typescript
  await User.findOneAndUpdate(
    { _id: user._id, diamonds: { $gte: amount } },
    { $inc: { diamonds: -amount } },
    { new: true, session }
  );
  ```
  This is strictly atomic:
  - If `diamonds < amount`, update returns `null`, and debit is rejected with `INSUFFICIENT_COINS`.
  - Creator Beans (`User.coins`) is completely isolated and cannot be debited by game bets.
- **Winning Credit Isolation**:
  ```typescript
  await User.findByIdAndUpdate(
    user._id,
    { $inc: { diamonds: winAmount } },
    { session, new: true }
  );
  ```
  Game winnings are credited as Spending Coins (`diamonds`), never as withdrawable Creator Beans (`coins`).

---

## 9. Conversion Ratio Verification

The system configuration was inspected across `YaroServer` and `YaroApp`:
- **Current Approved Conversion Ratio**: **200 Beans = 100 Coins** (**2:1 ratio**).
- **Fiat Value Parity**:
  - **200 Beans = ₹1.00 INR** (Withdrawal rate)
  - **100 Coins = ₹1.00 INR** (Nominal recharge conversion value)
- **Approved Active Conversion Packages**:
  1. 2,000 Beans → 1,000 Coins (₹10 equivalent)
  2. 4,000 Beans → 2,000 Coins (₹20 equivalent)
  3. 10,000 Beans → 5,000 Coins (₹50 equivalent)
  4. 20,000 Beans → 10,000 Coins (₹100 equivalent)
  5. 40,000 Beans → 20,000 Coins (₹200 equivalent)
  6. 100,000 Beans → 50,000 Coins (₹500 equivalent)
  7. 200,000 Beans → 100,000 Coins (₹1,000 equivalent)
  8. 400,000 Beans → 200,000 Coins (₹2,000 equivalent)
  9. 1,000,000 Beans → 500,000 Coins (₹5,000 equivalent)

---

## 10. Test Coverage and Actual Test Results

All test suites were executed independently in strict read-only fashion:

### A. YaroServer Core Currency Test Suites
Command:
```bash
node --test -r ts-node/register src/tests/preProductionCurrencyAudit.test.ts src/tests/coinMigrationCompatibility.test.ts
```
**Results**:
- **Total Tests**: 21
- **Passed**: **21**
- **Failed**: **0**
- **Duration**: 3.69s

Test cases verified:
1. `User Schema Isolation`: Changing `diamonds` never touches `coins` and vice versa (**PASS**).
2. `Coins Recharge`: Adds to `diamonds` without touching `coins` (**PASS**).
3. `Beans Earning`: Credits host `coins` without touching `diamonds` (**PASS**).
4. `Coins Gift Deduction`: Deducts ONLY sender `diamonds` (**PASS**).
5. `Beans Withdrawal`: Debits ONLY `coins` (**PASS**).
6. `Beans-to-Coins Conversion`: Converts Beans into Coins at 2:1 ratio (**PASS**).
7. `Greedy King Debit`: Debits ONLY `diamonds` (**PASS**).
8. `Greedy King Payout`: Credits ONLY `diamonds` (**PASS**).
9. `Idempotency & Duplicate Safety`: Retrying idempotency key prevents double debit (**PASS**).
10. `API Serialization`: `coins === diamonds`, `beans === coins` (**PASS**).

### B. YaroApp Client Test Suites
Command:
```bash
npx jest src/__tests__/rechargeBilling.test.js src/__tests__/greedyKingIntegration.test.js src/__tests__/meScreen.test.js
```
**Results**:
- **Test Suites**: 3 passed, 3 total
- **Tests**: **39 passed**, 39 total
- **Duration**: 2.41s

---

## 11. Defect Severity Matrix

| ID | Location | Description | Severity | Impact |
| :---: | :--- | :--- | :---: | :--- |
| **F-01** | `YaroServer/src/gift/gift.service.ts:551` | Updates `{ $inc: { beans: x, coins: x } }` | **CRITICAL** | Secondary persisted field created in MongoDB |
| **F-02** | `YaroServer/src/services/billing.service.ts:400` | Updates `{ $inc: { coins: x, beans: x } }` | **CRITICAL** | Secondary persisted field created in MongoDB |
| **F-03** | `YaroServer/src/services/coins.service.ts:29` | Updates `{ $inc: { coins: x, beans: x } }` | **CRITICAL** | Secondary persisted field created in MongoDB |
| **F-04** | `YaroServer/src/gift/gift.service.ts:375` | Resolves `user.coins ?? user.diamonds` in lean query | **CRITICAL** | Evaluates Beans instead of Coins for gift senders |
| **F-05** | `YaroApp/src/screens/user/ExchangeCoins.js:52` | Checks `(user?.coins || 0) < pack.coins` | **HIGH** | Blocks users with high Beans from converting to Coins |
| **F-06** | `YaroApp/src/screens/user/Withdrawal.js:59` | Direct payout balance falls back to `user?.coins` | **HIGH** | Blocks hosts from withdrawing earned Beans |
| **F-07** | `YaroApp/src/screens/user/Earning.js:73, 180, 184` | Displays `user?.coins` under "Available Beans" | **MEDIUM** | Cosmetic confusion: shows Spending Coins as Beans |

---

## 12. Exact Recommended Fixes

### Fix 1: Eliminate Dual-Persistence in Backend Services
```diff
--- a/src/gift/gift.service.ts
+++ b/src/gift/gift.service.ts
@@ -551,3 +551,3 @@
-          { $inc: { beans: perReceiverEarning, coins: perReceiverEarning } },
+          { $inc: { coins: perReceiverEarning } },

--- a/src/services/billing.service.ts
+++ b/src/services/billing.service.ts
@@ -400,3 +400,3 @@
-                    { $inc: { coins: hostEarning, beans: hostEarning } },
+                    { $inc: { coins: hostEarning } },

--- a/src/services/coins.service.ts
+++ b/src/services/coins.service.ts
@@ -29,3 +29,3 @@
-      updateObject = { $inc: { coins: amount, beans: amount } };
+      updateObject = { $inc: { coins: amount } };
```

### Fix 2: Correct Gift Balance Helper
```diff
--- a/src/gift/gift.service.ts
+++ b/src/gift/gift.service.ts
@@ -375,3 +375,3 @@
-    return Math.max(0, Number(user.coins ?? user.diamonds ?? 0));
+    return Math.max(0, Number(user.diamonds ?? 0));
```

### Fix 3: Fix Client-Side Balance Checks in YaroApp
```diff
--- a/src/screens/user/ExchangeCoins.js
+++ b/src/screens/user/ExchangeCoins.js
@@ -52,3 +52,3 @@
-    if ((user?.coins || 0) < pack.coins) {
+    if ((user?.beans || 0) < pack.coins) {

--- a/src/screens/user/Withdrawal.js
+++ b/src/screens/user/Withdrawal.js
@@ -59,3 +59,3 @@
-    const payoutBalance = economyBucket ? economyBucket.earnedBeans : (user?.coins || 0);
+    const payoutBalance = economyBucket ? economyBucket.earnedBeans : (user?.beans || 0);

--- a/src/screens/user/Earning.js
+++ b/src/screens/user/Earning.js
@@ -73,3 +73,3 @@
-    const coins = user?.coins || 0;
+    const coins = user?.beans || 0;
@@ -180,3 +180,3 @@
-                <Text style={styles.coinBalance}>{formatCompactBalance(user?.coins || 0)}</Text>
+                <Text style={styles.coinBalance}>{formatCompactBalance(user?.beans || 0)}</Text>
@@ -184,3 +184,3 @@
-                <Text style={styles.conversionValue}>₹ {formatCompactBalance((user?.coins || 0) / COIN_TO_INR_RATIO)}</Text>
+                <Text style={styles.conversionValue}>₹ {formatCompactBalance((user?.beans || 0) / COIN_TO_INR_RATIO)}</Text>
```

---

## 13. Deployment Blockers

Before production release, the following **4 deployment blockers** must be resolved and verified in a single staged patch:
1. **BLOCKER 1**: Fix dual-persistence incrementing in `gift.service.ts`, `billing.service.ts`, and `coins.service.ts`.
2. **BLOCKER 2**: Fix `getUserCoinsBalance` in `gift.service.ts` to read `diamonds`.
3. **BLOCKER 3**: Fix `ExchangeCoins.js:52` to validate `user?.beans`.
4. **BLOCKER 4**: Fix `Withdrawal.js:59` to fall back to `user?.beans`.

---

## 14. Final Readiness Status

### **`BLOCKED — REMEDIATION_REQUIRED_PRIOR_TO_RELEASE`**

- The architecture is structurally sound, and the live database is clean following the sentinel CAS repair.
- However, production code deployment must be held until the 4 blockers detailed above are resolved and approved by management.

**Antigravity has executed zero modifications and remains in strict read-only mode awaiting management instructions.**
