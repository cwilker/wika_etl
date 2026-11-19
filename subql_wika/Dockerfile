# Rebuild regularly for Node/Debian security updates. npm dependencies are locked.
FROM node:22-bookworm-slim AS build
WORKDIR /opt/wika-etl
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY schema.graphql project.yaml tsconfig.json tsconfig.test.json ./
COPY scripts ./scripts
COPY src ./src
COPY tests ./tests
RUN npm run codegen && npm run typecheck && npm run build && npm test \
    && npm audit --audit-level=high && npm cache clean --force

FROM build AS runtime-files
# tsx/esbuild run TypeScript tests during the build. The deployed indexer/query
# use compiled JavaScript and do not need this native Go executable or launcher.
RUN rm -rf node_modules/tsx node_modules/esbuild node_modules/@esbuild \
    node_modules/.bin/tsx node_modules/.bin/esbuild

FROM gcr.io/distroless/nodejs22-debian13:nonroot AS runtime
WORKDIR /opt/wika-etl
# Keep package managers, shells and the build image's OS out of the runtime.
COPY --from=runtime-files /opt/wika-etl /opt/wika-etl
# Service processes use the audited lockfile, not registry update checks.
ENV NODE_ENV=production NO_UPDATE_NOTIFIER=1
USER 65532:65532
EXPOSE 3000

FROM runtime AS indexer
ENTRYPOINT ["/nodejs/bin/node", "/opt/wika-etl/node_modules/@subql/node/bin/run"]

FROM runtime AS query
ENTRYPOINT ["/nodejs/bin/node", "/opt/wika-etl/node_modules/@subql/query/bin/run"]
