# 会议纪要 → 待办分发
# 零 npm 依赖：镜像里不需要 npm install，直接跑 node
FROM node:22-slim

WORKDIR /app

# 只拷贝运行需要的文件，截图和文档不进镜像
COPY package.json server.js ./
COPY lib ./lib
COPY public ./public

# Hugging Face Spaces 要求监听 0.0.0.0，且默认端口是 7860
ENV HOST=0.0.0.0
ENV PORT=7860
ENV NODE_ENV=production

EXPOSE 7860

CMD ["node", "server.js"]
