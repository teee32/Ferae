FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends python3-venv nodejs ngspice && useradd -m scientist
ENTRYPOINT ["python3","/execution/service.py","/test/config.json","/test/agent.sock"]
