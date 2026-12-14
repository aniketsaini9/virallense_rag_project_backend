# syntax=docker/dockerfile:1
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
ENV NODE_ENV=production MODEL_CACHE_DIR=/data/models UPLOAD_DIR=/data/uploads
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY migrations ./migrations
# Download the embedding model now so the first upload does not wait on the network.
# (tsx is a dev dependency, so run the compiled embedder directly.)
RUN mkdir -p /data/models /data/uploads \
 && node --input-type=module -e "import('./dist/services/embeddings.js').then(async m => { const v = await m.createLocalEmbedder('Xenova/all-MiniLM-L6-v2', '/data/models').embed(['warm-up']); console.log('model ready, dims', v[0].length); })" \
 && chown -R node:node /data
USER node
EXPOSE 4000
CMD ["node", "dist/index.js"]
