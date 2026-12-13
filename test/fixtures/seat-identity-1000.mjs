// Preload for tests that run the post-UID seat wrapper directly: it only runs as the seat UID/GID 1000 (a CI runner is 1001).
for (const name of ['getuid', 'geteuid', 'getgid', 'getegid']) process[name] = () => 1000
