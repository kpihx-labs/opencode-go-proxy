FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json cursor-opencode-proxy.js ./
RUN node --check cursor-opencode-proxy.js

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=builder /app/package.json /app/cursor-opencode-proxy.js ./
COPY config.json ./
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --retries=5 --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:8787/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "cursor-opencode-proxy.js"]
