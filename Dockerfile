# ---- 构建阶段：Node 22 生成可复现图样并构建发布版 ----
FROM node:22-bookworm-slim AS builder
WORKDIR /app

# 依赖安装（使用国内镜像源）；镜像只构建静态站点，不需要 Playwright 浏览器
COPY package*.json ./
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN npm config set registry https://registry.npmmirror.com && npm ci --no-audit --no-fund

# 复制源码与图样生成器（samples/ 已在 .dockerignore 排除，样本在镜像内重新生成）
COPY . .
# 生成器需要 DejaVu（阀号大字）与文泉驿（中文）字体
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-pil \
       fonts-dejavu-core fonts-wqy-zenhei \
    && rm -rf /var/lib/apt/lists/*
# 生成 3 张 16384×12288 合成图纸及多尺度瓦片（固定随机种子，可复现）
RUN python3 scripts/generate_drawings.py
# 生成 feature-5 扫描样本：第一批同名双件（V-7001 正向 / V-7002 方向6旋转）+ 后部截断件，
# 第二批 2019 旧图（V-6001）；有效件各约 528 MiB，写入 /app/samples 与 sample-manifest.json
RUN python3 scripts/generate_sample_tiffs.py

# 发布版构建（tsc + vite build -> /app/dist）
RUN npm run build

# ---- 运行阶段：nginx 托管静态发布版 ----
FROM nginx:1.27-bookworm
COPY --from=builder /app/dist /usr/share/nginx/html
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
# nginx debian 镜像默认不含 wget/curl，用 bash 内置 /dev/tcp 做存活探测
HEALTHCHECK --interval=15s --timeout=3s CMD bash -c 'exec 3<>/dev/tcp/127.0.0.1/80 && printf "GET /tiles/manifest.json HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n" >&3 && grep -q "200 OK" <&3' || exit 1
CMD ["nginx", "-g", "daemon off;"]
