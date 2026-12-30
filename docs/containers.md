# Running in a container

[← README](../README.md)

Under `REIKA_AUTO_APPROVE=bypass` (or `--yolo`) nothing asks you first, so a bad command runs. Inside a
container it runs against a copy of your project that you can throw away, installs work, and the network
is open. That suits a long session you don't want to watch. Reika needs no special mode for it.

Read [what it doesn't protect](#what-it-does-not-protect) before you pass in any credentials.

## The recipe

Start a container from your project's folder. This one uses a model server running on the same machine,
on port 8080:

```sh
export REIKA_MODEL=your-model REIKA_API_KEY=x   # a local server usually ignores the key

docker run -it --name reika \
  --add-host=host.docker.internal:host-gateway \
  -v "$PWD/.git":/src/.git:ro \
  -e TERM -e COLORTERM \
  -e REIKA_MODEL -e REIKA_API_KEY \
  -e REIKA_BASE_URL=http://host.docker.internal:8080/v1 \
  -e REIKA_AUTO_APPROVE=bypass \
  node:24 bash
```

Then, inside it:

```sh
npm install -g @alexwkleung/reika
git config --global --add safe.directory /src/.git
git config --global user.name "Your Name"
git config --global user.email you@example.com
git clone /src /work && cd /work
reika
```

- **Only `.git` is mounted, read-only.** The container gets your commits and can't change them. Files git
  doesn't track, such as `.env`, stay out. So do uncommitted changes: commit them first if the model needs
  them.
- **`safe.directory`** is needed on Linux, where the mounted files belong to your user and the container
  runs as root. Without it the clone stops with `detected dubious ownership`.
- **The name and email** let the model commit. A new container has no git identity.
- **`node:24` includes git and Python.** `node:24-slim` has no git.
- **In a git worktree**, `.git` is a file rather than a folder. Mount the main checkout's `.git` instead,
  which `git rev-parse --path-format=absolute --git-common-dir` prints. The clone then starts on the main
  checkout's branch, so switch to yours.

For a hosted API, set `REIKA_BASE_URL` to its address and leave out `--add-host`.

For one unattended turn, run `reika -p "your prompt"` in place of `reika`.

## Getting the work back

Have the work committed inside the container, then run this in your project's folder:

```sh
docker cp reika:/work/.git ../reika-work.git
git fetch ../reika-work.git HEAD:from-container
```

That makes a branch called `from-container` to review and merge like any other. Fetch from the copied
folder, but don't run other git commands inside it: its config and hooks came from the container, and git
can run programs they name.

The container keeps its files after you exit. `docker start -ai reika` reopens it, with the project in
`/work` and earlier sessions under `/resume`. `docker rm reika` deletes it, along with any work you
haven't copied out.

### Mounting the project itself

`-v "$PWD":/work` with no clone shows every edit on your machine right away. A bad command can then
delete the real project and its `.git`, and the model can read untracked files such as `.env`. Use it only
for a project you have pushed somewhere else.

## Reaching a local model

Keep the model server outside the container on a Mac, because Linux containers there can't use the GPU
through Metal. `host.docker.internal` is the container's name for your machine.

- **macOS:** a server listening only on `127.0.0.1` can be reached. This was tested with Colima.
- **Linux:** the name points at Docker's bridge address, so a server on `127.0.0.1` can't be reached. Have
  it listen on the bridge address (often `172.17.0.1`). `0.0.0.0` works too, but it also opens the server
  to your network.

Reika 0.20.0 and earlier treat `host.docker.internal` as a hosted API, which turns off some of what it
does for local servers, such as asking the chat template to keep earlier reasoning. Later versions treat
it as local.

## What's missing on Linux

The container is Linux, even on a Mac, so the [Linux column](platforms.md#what-differs-by-platform)
applies:

- **No command sandbox.** The container is the only boundary around the model's commands.
- **No web search by default.** The image has no Chrome. The model can still open links, and
  `REIKA_SEARXNG_URL` adds search.
- **No image or PDF reading until you install the tools.** This also adds ripgrep, for faster searches:

  ```sh
  apt-get update && apt-get install -y ripgrep poppler-utils tesseract-ocr
  ```

## What it does not protect

- **Credentials you pass in.** The model's commands can use them or send them anywhere. Pass only what
  the task needs, with the narrowest access you can give it.
- **The network.** It is fully open. That includes your local network and, through
  `host.docker.internal`, other services on your own machine.
- **Anything you mount.** Never mount your home folder, or the Docker socket
  (`/var/run/docker.sock`), which gives the container control of the host.
- **The kernel.** A container shares it with the machine that runs it, so a kernel bug can be a way out.
  On a Mac that machine is Docker's Linux VM. On Linux it is your own system, so for stronger isolation
  run the same steps in a virtual machine.

## What was tested

This page was tested in December 2026 with Reika 0.20.0 and the `node:24` image, on Docker Engine 29.5
under Colima on an Apple Silicon Mac, using a mock model server. The Linux ownership error was reproduced
there too. Docker Desktop, Podman and a native Linux host have not been tried. If something differs
there, please [open an issue](https://github.com/alexwkleung/reika/issues).
