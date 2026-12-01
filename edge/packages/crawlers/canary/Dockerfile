FROM docker.io/oven/bun:1.4.4-slim@sha256:13b43f8bb2c63f5d89c56205c4279b85620363296a00ada33ff7ad568f3688e7
WORKDIR /app
COPY --chmod=0644 server.mjs ./server.mjs
USER bun
EXPOSE 8080
ENTRYPOINT ["bun","/app/server.mjs"]
