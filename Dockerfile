FROM node:24.24.0-alpine
LABEL org.opencontainers.image.source="https://github.com/hurdoo/mailbox"
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 STORAGE_DIR=/data
WORKDIR /app
COPY package.json ./
COPY server ./server
# 능력(capability) 없는 UID 0도 읽을 수 있게 한다.
RUN chmod -R a+rX /app
EXPOSE 3000
CMD ["node", "--disable-warning=ExperimentalWarning", "--max-old-space-size=48", "server/index.mjs"]
