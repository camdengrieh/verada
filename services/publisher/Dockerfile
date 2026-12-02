# Build context: repository root (the publisher consumes the workspace SDK and Arkiv registry).
#   docker build -f services/publisher/Dockerfile .                           # host arch
#   docker build --platform linux/amd64 -f services/publisher/Dockerfile .    # ECS (X86_64)
FROM node:22-slim AS deps
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN npm install -g pnpm@10.0.0
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/sdk/package.json packages/sdk/package.json
COPY packages/arkiv-registry/package.json packages/arkiv-registry/package.json
COPY packages/curator/package.json packages/curator/package.json
COPY packages/cause-catalog/package.json packages/cause-catalog/package.json
COPY packages/endaoment-client/package.json packages/endaoment-client/package.json
COPY services/publisher/package.json services/publisher/package.json
RUN pnpm install --prod --frozen-lockfile --filter @varada/publisher...

# Native Barretenberg for the Noir tally prover (Base). The pinned version is the one the deployed
# TallyVerifier was generated with (`BB_VERSION` in @varada/sdk/noir); @aztec/bb.js publishes the
# same nightly's native `bb` for linux, so it comes from the npm registry with the lockfile's
# integrity and a per-arch sha256, then `bb --version` must name the pin.
FROM node:22-slim AS bb
ARG TARGETARCH
ARG BB_VERSION=5.0.0-nightly.20260324
ARG BB_JS_INTEGRITY=sha512-d7QJwqDW8DBBJZ1PF8zfHJEz/jL1MrPbxQ3qMjfNeCBrYjYYqseTHnjD4+omuHbKgNtwhbqWBVedHZfLwTmvlQ==
ARG BB_SHA256_AMD64=c47da22e106adb6b4bafa5e6e09eadacd24777f8bf6afbe1ac99f41a39b1bd8e
ARG BB_SHA256_ARM64=eedaee6a8b0bf5135d52b7fc7f9ab235d01a851060aa3dd771259fba14699be7
WORKDIR /bb
RUN set -eu; \
    case "${TARGETARCH:-amd64}" in amd64) sum="$BB_SHA256_AMD64";; arm64) sum="$BB_SHA256_ARM64";; *) echo "unsupported arch ${TARGETARCH}"; exit 1;; esac; \
    npm pack --silent "@aztec/bb.js@${BB_VERSION}" > name.txt; \
    tgz="$(cat name.txt)"; \
    got="sha512-$(node -e "process.stdout.write(require('crypto').createHash('sha512').update(require('fs').readFileSync('$tgz')).digest('base64'))")"; \
    [ "$got" = "$BB_JS_INTEGRITY" ] || { echo "bb.js tarball integrity mismatch: $got"; exit 1; }; \
    tar -xzf "$tgz" "package/build/${TARGETARCH:-amd64}-linux/bb"; \
    mv "package/build/${TARGETARCH:-amd64}-linux/bb" /bb/bb; \
    echo "$sum  /bb/bb" | sha256sum -c -; \
    chmod 0755 /bb/bb; \
    [ "$(/bb/bb --version)" = "$BB_VERSION" ] || { echo "bb --version is not $BB_VERSION"; exit 1; }; \
    rm -rf package "$tgz" name.txt

FROM node:22-slim AS runtime
ENV NODE_ENV=production PORT=42070 BB=/usr/local/bin/bb
WORKDIR /app
RUN chown node:node /app
COPY --from=bb /bb/bb /usr/local/bin/bb
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --from=deps --chown=node:node /app/packages/sdk/node_modules ./packages/sdk/node_modules
COPY --from=deps --chown=node:node /app/packages/arkiv-registry/node_modules ./packages/arkiv-registry/node_modules
COPY --from=deps --chown=node:node /app/packages/curator/node_modules ./packages/curator/node_modules
COPY --from=deps --chown=node:node /app/packages/cause-catalog/node_modules ./packages/cause-catalog/node_modules
COPY --from=deps --chown=node:node /app/packages/endaoment-client/node_modules ./packages/endaoment-client/node_modules
COPY --from=deps --chown=node:node /app/services/publisher/node_modules ./services/publisher/node_modules
COPY --chown=node:node packages/sdk/package.json ./packages/sdk/package.json
COPY --chown=node:node packages/sdk/src ./packages/sdk/src
# The compiled Noir circuits (`@varada/sdk/noir/circuits/*.json`): the tally circuit the keeper proves.
COPY --chown=node:node packages/sdk/circuits ./packages/sdk/circuits
COPY --chown=node:node packages/arkiv-registry/package.json ./packages/arkiv-registry/package.json
COPY --chown=node:node packages/arkiv-registry/src ./packages/arkiv-registry/src
COPY --chown=node:node packages/curator/package.json ./packages/curator/package.json
COPY --chown=node:node packages/curator/src ./packages/curator/src
COPY --chown=node:node packages/cause-catalog/package.json ./packages/cause-catalog/package.json
COPY --chown=node:node packages/cause-catalog/src ./packages/cause-catalog/src
COPY --chown=node:node packages/endaoment-client/package.json ./packages/endaoment-client/package.json
COPY --chown=node:node packages/endaoment-client/src ./packages/endaoment-client/src
WORKDIR /app/services/publisher
COPY --chown=node:node services/publisher/package.json services/publisher/tsconfig.json ./
COPY --chown=node:node services/publisher/src ./src
COPY --chown=node:node services/publisher/scripts ./scripts
COPY --chown=node:node tsconfig.base.json /app/tsconfig.base.json
USER node
# bb fetches the BN254 / Grumpkin CRS points it needs (from crs.aztec-labs.com) on first use and
# caches them in ~/.bb-crs. Proving once at build time bakes them into the image, so the keeper
# never depends on that host at run time, and doubles as a build-time test of the whole prover
# (noir_js, bb, the shipped circuit and its VK hash) with a throwaway TEST key.
RUN node_modules/.bin/tsx scripts/noir-smoke.ts && ls -l /home/node/.bb-crs
EXPOSE 42070
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||42070)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node_modules/.bin/tsx", "src/index.ts"]
