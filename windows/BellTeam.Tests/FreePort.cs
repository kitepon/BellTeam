using System.Net;
using System.Net.Sockets;

namespace BellTeam.Tests;

// A port the OS says is free: a random one may be taken, and HttpListener.Start() then throws.
internal static class FreePort
{
    public static int Next()
    {
        var probe = new TcpListener(IPAddress.Loopback, 0); probe.Start();
        var port = ((IPEndPoint)probe.LocalEndpoint).Port; probe.Stop();
        return port;
    }
}
