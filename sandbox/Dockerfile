# Bounty Board sandbox terminal image.
# Build on the host that runs terminal_service.py, matching the host user so
# files created in /report keep the host owner:
#   docker build -t bbterm-sandbox:latest --build-arg UID=$(id -u) --build-arg GID=$(id -g) sandbox/
FROM debian:stable-slim

ARG UID=1000
ARG GID=1000

RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      bash ca-certificates curl wget jq openssl git python3 python3-requests httpie \
      python3-pip python3-venv python3-httpx python3-bs4 python3-lxml python3-websocket python3-jwt \
      python3-cryptography python3-yaml sqlite3 libatomic1 \
      nodejs npm ncat socat tmux less nano vim-tiny procps iproute2 dnsutils file unzip xxd \
 && rm -rf /var/lib/apt/lists/*

# Browser PoCs (Ryu: the report agent must be able to build and run them). Python and Node
# Playwright at the same version share one Chromium in /opt/ms-playwright (read-only at run time;
# the container's HOME and /tmp are writable tmpfs). Chromium reaches the web only through the
# sandbox proxy: pass proxy={"server": os.environ["HTTPS_PROXY"]} when launching.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    NODE_PATH=/usr/local/lib/node_modules \
    PIP_BREAK_SYSTEM_PACKAGES=1
ARG PLAYWRIGHT_VERSION=1.66.0
RUN pip3 install --no-cache-dir --root-user-action=ignore "playwright==${PLAYWRIGHT_VERSION}" \
 && python3 -m playwright install --with-deps chromium \
 && chmod -R a+rX /opt/ms-playwright \
 && rm -rf /var/lib/apt/lists/* /root/.cache /tmp/*
# The playwright command is Node's; Python's is "python3 -m playwright" (both would install /usr/local/bin/playwright).
RUN rm -f /usr/local/bin/playwright \
 && npm install -g --no-fund --no-audit "playwright@${PLAYWRIGHT_VERSION}" \
 && rm -rf /root/.npm /tmp/*

RUN groupadd -g "${GID}" sandbox \
 && useradd -m -u "${UID}" -g "${GID}" -d /home/sandbox -s /bin/bash sandbox \
 && mkdir -p /report /run/bbterm

COPY bbterm-forward.py /usr/local/bin/bbterm-forward
COPY bbterm-ports.py /usr/local/bin/bbterm-ports
COPY bashrc /etc/bbterm.bashrc
RUN chmod 0755 /usr/local/bin/bbterm-forward /usr/local/bin/bbterm-ports \
 && echo '[ -f /etc/bbterm.bashrc ] && . /etc/bbterm.bashrc' >> /etc/bash.bashrc \
 && echo '[ -f /etc/bbterm.bashrc ] && . /etc/bbterm.bashrc' >> /etc/profile

USER sandbox
WORKDIR /report
# The service runs the container with --init, --network none, --read-only and
# the proxy socket mounted at /run/bbterm/proxy.sock. The forwarder is PID 1's child.
# The same process runs the preview-ports agent as a supervised thread; it dials
# out to /run/bbterm/ports.sock (only present with --preview-ports).
CMD ["python3", "/usr/local/bin/bbterm-forward", "3128", "/run/bbterm/proxy.sock", "/run/bbterm/ports.sock"]
