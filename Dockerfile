# One long-running process: Conversation Relay keeps a WebSocket open for the whole call,
# and live calls, approvals and the dashboard share memory. Run a single instance.
FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --include=dev
COPY tsconfig.json ./
COPY src ./src
COPY demo ./demo
EXPOSE 8080
USER node
CMD ["npx", "tsx", "demo/server.ts"]
