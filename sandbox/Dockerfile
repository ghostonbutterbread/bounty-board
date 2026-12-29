# Bounty Board sandbox terminal image.
# Build on the host that runs terminal_service.py, matching the host user so
# files created in /report keep the host owner:
#   docker build -t bbterm-sandbox:latest --build-arg UID=$(id -u) --build-arg GID=$(id -g) sandbox/
FROM debian:stable-slim

ARG UID=1000
ARG GID=1000

# Everyday command-line tools. Everything here must work through the sandbox proxy (the container has no
# network of its own): tools that need raw sockets or DNS (nmap, whois, ping) are left out on purpose,
# because behind the proxy they would fail or, worse, report wrong results.
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      bash ca-certificates curl wget jq openssl git python3 python3-requests httpie \
      python3-pip python3-venv python3-httpx python3-bs4 python3-lxml python3-websocket python3-jwt \
      python3-cryptography python3-yaml sqlite3 libatomic1 xz-utils \
      ncat socat tmux less nano vim-tiny procps iproute2 file unzip zip p7zip-full xxd bsdextrautils \
      ripgrep fd-find tree rsync openssh-client make xauth tigervnc-standalone-server novnc websockify \
 && ln -s /usr/bin/fdfind /usr/local/bin/fd \
 && rm -rf /var/lib/apt/lists/*

# Node from nodejs.org: Debian's is too old to honour the proxy variables (NODE_USE_ENV_PROXY needs
# 22.21 or 24.5), so fetch() and https.get() could not reach anything.
ARG NODE_VERSION=24.24.0
RUN cd /tmp \
 && curl -fsSLO "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
 && curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt" | grep " node-v${NODE_VERSION}-linux-x64.tar.xz\$" | sha256sum -c - \
 && tar -xJf "node-v${NODE_VERSION}-linux-x64.tar.xz" -C /usr/local --strip-components=1 --no-same-owner \
      --exclude='*/CHANGELOG.md' --exclude='*/README.md' --exclude='*/include' \
 && rm -rf /tmp/* && node --version && npm --version

# Browser PoCs (Ryu: the report agent must be able to build and run them). Python and Node
# Playwright at the same version share one Chromium in /opt/ms-playwright (read-only at run time;
# the container's HOME and /tmp are writable tmpfs). Chromium takes the sandbox proxy from the
# environment, so a plain launch() works.
# What someone installs in a sandbox goes to /work, which is kept for that report across resets:
# pip (user base), npm install -g (prefix), and both bin folders are last on PATH.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    PYTHONUSERBASE=/work/.local \
    NPM_CONFIG_PREFIX=/work/.npm-global \
    NODE_PATH=/usr/local/lib/node_modules:/work/.npm-global/lib/node_modules \
    PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/work/.local/bin:/work/.npm-global/bin:/opt/host-tools \
    PIP_BREAK_SYSTEM_PACKAGES=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1 \
    NPM_CONFIG_UPDATE_NOTIFIER=false LANG=C.UTF-8
ARG PLAYWRIGHT_VERSION=1.66.0
RUN pip3 install --no-cache-dir --root-user-action=ignore "playwright==${PLAYWRIGHT_VERSION}" \
 && python3 -m playwright install --with-deps chromium \
 && chmod -R a+rX /opt/ms-playwright \
 && rm -rf /var/lib/apt/lists/* /root/.cache /tmp/*
# Python libraries PoCs ask for most. socksio and PySocks: without them httpx refuses to start (ALL_PROXY is
# a SOCKS address) and requests cannot use a socks5:// proxy.
RUN pip3 install --no-cache-dir --root-user-action=ignore \
      aiohttp flask pillow pycryptodome PySocks socksio websockets
# The playwright command is Node's; Python's is "python3 -m playwright" (both would install /usr/local/bin/playwright).
RUN rm -f /usr/local/bin/playwright \
 && npm install -g --prefix /usr/local --no-fund --no-audit "playwright@${PLAYWRIGHT_VERSION}" \
 && rm -rf /root/.npm /tmp/*

RUN groupadd -g "${GID}" sandbox \
 && useradd -m -u "${UID}" -g "${GID}" -d /home/sandbox -s /bin/bash sandbox \
 && mkdir -p /report /work /run/bbterm

COPY bbterm-forward.py /usr/local/bin/bbterm-forward
COPY bbterm-ports.py /usr/local/bin/bbterm-ports
COPY bashrc /etc/bbterm.bashrc
COPY chromium.sh /usr/local/bin/chromium
COPY watch-browser.sh /usr/local/bin/watch-browser
COPY ssh_config /etc/ssh/ssh_config.d/bbterm.conf
# "httpx" is the recon tool (--sandbox-tool); the Python library's command of that name goes, the library stays.
RUN rm -f /usr/bin/httpx \
 && chmod 0644 /etc/ssh/ssh_config.d/bbterm.conf /etc/bbterm.bashrc \
 && chmod 0755 /usr/local/bin/bbterm-forward /usr/local/bin/bbterm-ports /usr/local/bin/chromium /usr/local/bin/watch-browser \
 && echo '[ -f /etc/bbterm.bashrc ] && . /etc/bbterm.bashrc' >> /etc/bash.bashrc \
 && echo '[ -f /etc/bbterm.bashrc ] && . /etc/bbterm.bashrc' >> /etc/profile

USER sandbox
WORKDIR /report
# The service runs the container with --init, --network none, --read-only and
# the proxy socket mounted at /run/bbterm/proxy.sock. The forwarder is PID 1's child.
# The same process runs the preview-ports agent as a supervised thread; it dials
# out to /run/bbterm/ports.sock (only present with --preview-ports).
CMD ["python3", "/usr/local/bin/bbterm-forward", "3128", "/run/bbterm/proxy.sock", "/run/bbterm/ports.sock"]
