# Noir decryptor key ceremony and rotation (WP6)

Base governance votes are encrypted to one Grumpkin public key `PK = sk*G` registered on
`NoirVotingScheme` (Base `0x3371fD6226D48FdD7DC7fa51849386e9933861fF`). Whoever holds `sk` can tally
(and can read every ballot of the polls under that key), so the key is held as described in the
design's trust level **L0 with an L1 backup** ([design](design/noir-voting-scheme.md), sections 6
and 7): the Base keeper holds `sk`; a Shamir **2-of-3** split of the same `sk` is the recovery path if
the keeper's copy is lost. Ethereum mainnet is unaffected: it keeps the Zama scheme.

The tool is `services/publisher/scripts/noir-key.ts`:

```sh
pnpm --filter @varada/publisher noir-key <command> …
```

It works only on paths you pass at run time, never prints `sk` or a share value, writes every
secret file with mode `0600` and refuses to overwrite an existing file.

| Command | What it does |
| --- | --- |
| `custody --label <label>` | prints the custody tag `keccak256(label)` |
| `keygen --out <file> --label <label>` | new key file; prints `PK`, the custody tag and the owner's `addKey` / `setDefaultKey` calls |
| `pubkey --key <file> [--rpc <url> [--key-id <id>]]` | prints `PK` and the custody tag; with `--rpc`, compares with `keys(id)` on Base (default: `defaultKeyId`) |
| `split --key <file> --out-dir <dir> [--threshold 2 --shares 3] [--label <label>]` | Shamir split with Feldman commitments; checks that every pair recombines before it returns |
| `verify-share --share <file> [--share …] [--rpc <url>]` | checks a share against its commitments and the public key (and, with `--rpc`, the key on chain) |
| `combine --share <a> --share <b> --out <file>` | recombines `threshold` shares into a key file and checks it against `PK` |
| `secret-json --key <file> --current <json> --out <json> [--append] [--field noirDecryptorKey]` | copies the current Secrets Manager JSON with the key added under `noirDecryptorKey` (`--append`: after the keys already there) |

## Formats

**Custody tag.** `NoirVotingScheme.addKey(x, y, custody)` records `custody` in `KeyAdded`. It is
`keccak256` of a UTF-8 label, exactly Solidity's `keccak256("<label>")`. The label names the chain,
the trust level, the holder, the date and, for a split, the threshold:

```
varada <chain> <L0|L1|L2> <holder> key <YYYY-MM-DD>[ <t>-of-<n>]
```

Key 1 on Base was registered by `DeployBase.s.sol` with the label
`varada base L0 keeper key 2026-11-14`, tag
`0x5f6c8ac657cffbdc003b970cce2022ae4c0340f071c18092b4b8dfdabffc5f50` (read back from Base's
`KeyAdded(1, …)` log). Keep the label of every key with its ceremony record: the tag only proves a
label, it does not contain it.

**Key file** (`varada-noir-key/v1`): `{format, curve: "grumpkin", label, custody, sk, pk: {x, y},
createdAt}`, all numbers as 32-byte hex. The tool also reads older layouts (the scalar under `sk`,
`secretKey`, `privateKey`, … with an optional `pk`/`publicKey`/`pkX,pkY`, or a bare hex scalar) and
always checks a stated public key against `sk*G`.

**Share file** (`varada-noir-key-share/v1`, scheme `shamir-feldman/grumpkin-order`):
`{threshold, shares, index, share, pk, label, custody, commitments[], setId, createdAt}`. The
polynomial is over the Grumpkin group order `n` (prime) with `f(0) = sk`; `share = f(index)`;
`commitments[j] = a_j*G` with `commitments[0] = PK`; `setId = keccak256(commitments)`. A holder
checks their share with `verify-share` (it must satisfy `share*G = Σ commitments[j]*index^j`) without
learning anything about `sk`. One share alone reveals nothing.

**Keeper secret.** The Base keeper reads `NOIR_DECRYPTOR_KEY` from the `noirDecryptorKey` field of
the `varada/dev/publisher` secret (see DEPLOYMENT.md, "Base production"): one `0x`-prefixed 32-byte
scalar, or several comma-separated during a rotation overlap (what `secret-json` writes; the keeper
also reads the JSON key shapes listed in the publisher README, "Decryptor key", and `secret-json
--append` reads any of them back). The keeper matches each poll's pinned key
(`tallyCursor(...).keyId` → `keys(id)`) to the scalar whose `sk*G` equals it. A value the keeper
cannot parse turns proving off (logged at `error` every run) but not the rest of the keeper.

## Back up the existing Base key (2-of-3), once

The deploy generated key 1 at `~/.varada/noir-decryptor-base.json`. On the owner's machine (not on a
shared or networked one if avoidable):

```sh
umask 077
K=~/.varada/noir-decryptor-base.json
pnpm --filter @varada/publisher noir-key pubkey --key $K --rpc https://mainnet.base.org --key-id 1
#   must print "MATCHES"; if the file has no label, pass --label "varada base L0 keeper key 2026-11-14"
pnpm --filter @varada/publisher noir-key split --key $K --out-dir ~/varada-shares \
  --label "varada base L0 keeper key 2026-11-14"
pnpm --filter @varada/publisher noir-key verify-share --share ~/varada-shares/<each file> --rpc https://mainnet.base.org --key-id 1
```

Give each of the three holders exactly one share file (encrypted removable media, a password
manager item, or paper with the JSON printed; never all three in one place, never in git or chat).
Record in the ceremony log: date, label, custody tag, `setId`, which holder has which index. Then
delete the share files from the machine that made them. The keeper copy of `sk` stays in Secrets
Manager.

**Destroy the plaintext key file.** Once both of these hold, the key file is only a liability:

1. the keeper's copy works: the `noirDecryptorKey` field holds this scalar and the running keeper
   logs `noir tally prover ready` with the expected number of keys (no `noir decryptor key
   unusable`), and
2. the split recovers it: every share verified (`verify-share … --rpc … --key-id <id>`), and two of
   them recombine to the on-chain key on the ceremony machine:
   ```sh
   umask 077; T=$(mktemp -d)
   pnpm --filter @varada/publisher noir-key combine --share <a.json> --share <b.json> --out $T/key.json \
     --rpc https://mainnet.base.org --key-id <id>       # must print MATCHES
   rm -P $T/*; rmdir $T
   ```

then destroy the original: `rm -P <key file>` (here `$K`), and any copy of it (backups, the
`current.json` / `next.json` files `secret-json` read and wrote, which hold every scalar of the
secret). Record the date in the ceremony log. From then on the only copies are Secrets Manager and
the three shares.

## Recovery (the keeper's secret is lost)

Two holders bring their shares to one machine. Recover the key the polls need: normally the current
default key, whose id is `defaultKeyId()` (key 1 only until the first rotation); during a rotation
overlap the old key too (its id is in the ceremony log), each from its own set of shares. Check each
recovered key against the id it was registered under:

```sh
umask 077; T=$(mktemp -d)
S=0x3371fD6226D48FdD7DC7fa51849386e9933861fF
N=$(cast call $S 'defaultKeyId()(uint32)' --rpc-url https://mainnet.base.org)   # or the old key's id
pnpm --filter @varada/publisher noir-key combine --share <a.json> --share <b.json> --out $T/key.json \
  --rpc https://mainnet.base.org --key-id $N       # must print MATCHES
aws secretsmanager get-secret-value --region eu-north-1 --secret-id varada/dev/publisher \
  --query SecretString --output text > $T/current.json
pnpm --filter @varada/publisher noir-key secret-json --key $T/key.json --current $T/current.json --out $T/next.json
#   overlap: recover the other key into $T/old.json the same way, then
#   secret-json --key $T/old.json --current $T/next.json --out $T/both.json --append, and put both.json
aws secretsmanager put-secret-value --region eu-north-1 --secret-id varada/dev/publisher --secret-string file://$T/next.json
rm -P $T/*; rmdir $T
aws ecs update-service --region eu-north-1 --cluster Varada-dev-Publisher-ClusterEB0386A7-A2dBkSidbVTI \
  --service Varada-dev-Publisher-Base --force-new-deployment     # the keeper reads the key at start
```

Polls that closed while the key was missing still tally late: the scheme has no deadline of its
own, epochs fall back to the default cause after `tallyGrace` (design section 8), and a late proof
is accepted for any poll that is not final yet.

## Rotation runbook (`addKey` + `setDefaultKey`)

Rotate on a schedule (the design suggests weekly to monthly) and at once if the keeper host or the
secret may have leaked. A rotation bounds what a later compromise of a key can read to the polls
pinned to it.

1. **New key, offline.** `keygen --out <new.json> --label "varada base L0 keeper key <date>"`, then
   `split` and `verify-share` exactly as above, and hand out the new shares. Note the printed `PK`,
   custody tag and owner calls.
2. **Keeper first.** Add the new scalar next to the old one, so the keeper can tally both:
   `secret-json --key <new.json> --current <current.json> --out <next.json> --append`,
   `put-secret-value`, then `update-service … --service Varada-dev-Publisher-Base
   --force-new-deployment`. Check the keeper log lists two keys and that the new task is healthy.
   Doing this before the chain switch means no poll is ever pinned to a key the keeper lacks.
   Then destroy `<new.json>`, `<current.json>` and `<next.json>` exactly as in "Destroy the
   plaintext key file" above (the keeper holds both keys and the new split recombines; step 6
   recombines the new key from two shares when it needs it again).
3. **Site first, too.** The web app only encrypts to keys pinned in its build: `noirKeys` in
   `contracts/deployments/8453.json` (`{"<id>": {"x": "0x…", "y": "0x…"}}`, bundled through
   `pnpm --filter @varada/sdk gen:deployments`). A poll pinned to an id the build lacks refuses to
   vote ("update the site"), and a key read from an RPC that differs from the pin is refused. So add
   the new key under the id `addKey` will assign (`keyCount() + 1`), keep the old ones, regenerate,
   review, and release the site before step 4's `setDefaultKey`. After `addKey`, check the pinned
   point against `keys(N)` (step 4's `cast call`). If `addKey` lands on another id, fix the record
   and release again before `setDefaultKey`.
4. **Owner on Base** (owner `0x86Ee4f0aB954D101B408Ac8791402679d9E2ffDE`, with its own signer;
   review each call first):
   ```sh
   S=0x3371fD6226D48FdD7DC7fa51849386e9933861fF
   cast send $S 'addKey(uint256,uint256,bytes32)' <x> <y> <custody>   --rpc-url https://mainnet.base.org --account <owner>
   cast call $S 'keyCount()(uint32)' --rpc-url https://mainnet.base.org                       # = new id N
   cast call $S 'keys(uint32)(uint256,uint256)' <N> --rpc-url https://mainnet.base.org      # = x, y
   cast send $S 'setDefaultKey(uint32)' <N> --rpc-url https://mainnet.base.org --account <owner>
   for G in 0x6c90abE8c1487c80d0FaF16305Be3589c358Aea6 0x1dD9Ab1D7A989C49310ACFbe08b0FA33AF9967b5 0x6ad32715cFab2543a27c778cDE3eC3613EF9818B; do
     cast call $S 'keyIdOf(address)(uint32)' $G --rpc-url https://mainnet.base.org   # 0 = follows the default
   done
   ```
   A governor with a non-zero `keyIdOf` keeps its own key: move it with `setGovernorKey(governor, N)`
   or set it to 0. `addKey` reverts for a point that is not on Grumpkin, `setDefaultKey` for an
   unknown id.
5. **Overlap.** Every poll pins its key id when it opens, so polls opened before step 4 still need
   the old `sk`. Keep the old scalar in the keeper until no poll pinned to it is open or closed but
   not final. Upper bounds on Base: epoch polls end within `epochLength + tallyGrace` (45 min + 2 h on
   the current cycle), rotation polls within their voting period plus execution window (at most
   7 + 14 days), takeover polls within their period (at most 30 days) plus execution window. In
   practice keep it 31 days, or until the keeper reports no unfinished poll on the old key id.
   The web app encrypts to the poll's pinned key (`tallyCursor().keyId`), never to the default, so
   voters on old polls are not affected by the switch.
6. **Retire the old key.** Rewrite `noirDecryptorKey` without the old scalar: recombine the new key
   from two of its shares into a temporary directory (as in "Recovery", `--key-id` the new id),
   `secret-json` without `--append` on it, `put-secret-value`, force a new deployment, then `rm -P`
   the temporary files. Destroy every copy of the old `sk`, including its three shares (tell the
   holders), and record the date in the ceremony log. The old key stays registered on chain (keys are never removed) but nothing new pins it.

**Emergency rotation** (suspected leak): do steps 1 to 4 immediately. Polls already pinned to the
leaked key cannot be re-keyed; their privacy is lost to whoever has the key, but their results
cannot be forged (the tally proof binds every ballot and the rules). Finish them with the old key,
then retire it.
