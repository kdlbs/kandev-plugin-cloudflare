FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git openssh-client curl ca-certificates procps python3 bash \
    && rm -rf /var/lib/apt/lists/* && mkdir -p /workspace && chmod 700 /workspace
WORKDIR /workspace
ENTRYPOINT ["sleep", "infinity"]
