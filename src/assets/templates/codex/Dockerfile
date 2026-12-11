# Codex on AgentCore Runtime: the whole Codex agent loop runs in this container.
#
# Same base image as the bedrock-managed-agents template. It ships snapshot-safe OpenSSL, which
# reseeds its random number generator after a platform version V2 snapshot restore.
FROM public.ecr.aws/lambda/microvms:al2023-minimal

# git: Codex works in a Git repository, and the server reports the changed files with git.
# python3.14: the server and the commands the agent runs. findutils, tar, gzip: Codex's installer.
RUN dnf install -y tar gzip findutils shadow-utils ca-certificates git python3.14 \
 && dnf clean all \
 && ln -sf /usr/bin/python3.14 /usr/local/bin/python3 \
 && useradd -m -u 1000 app

# Codex, installed with OpenAI's installer, which checks the archive's sha256. Pin the release so
# every image build gets the same Codex.
ARG CODEX_RELEASE=0.176.0
RUN curl -fsSL https://chatgpt.com/codex/install.sh -o /tmp/install-codex.sh \
 && CODEX_RELEASE=${CODEX_RELEASE} CODEX_NON_INTERACTIVE=1 \
    CODEX_INSTALL_DIR=/opt/codex/bin CODEX_HOME=/opt/codex \
    sh /tmp/install-codex.sh \
 && chmod -R a+rX /opt/codex \
 && rm /tmp/install-codex.sh \
 && /opt/codex/bin/codex --version

WORKDIR /opt/codex-server
COPY server.py ./
USER app
ENV HOME=/home/app CODEX_HOME=/home/app/.codex CODEX_BINARY=/opt/codex/bin/codex

EXPOSE 8080
CMD ["python3", "-u", "/opt/codex-server/server.py"]
