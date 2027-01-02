using System.Collections.Concurrent;
using System.IO.Compression;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Runtime.CompilerServices;
using System.Text.Json;

namespace BellTeam.Core;

public sealed class BellApiException(string message, HttpStatusCode? status = null, string? code = null, string? reason = null) : Exception(message)
{
    public HttpStatusCode? Status { get; } = status;
    // The server's machine-readable "error" value (for example SCREEN_SEAT_ABSENT) when the answer carried one.
    public string? Code { get; } = code;
    // The server's plain "reason" text when the refusal carried one (for example Lattice's LATTICE_UNBLOCK_REFUSED).
    public string? Reason { get; } = reason;
    // The server may or may not have acted: no HTTP answer, an unreadable answer, or a server error.
    public static bool IsResultUnconfirmed(Exception error) => error is not BellApiException { Status: not null } || (int)((BellApiException)error).Status! >= 500;
    // The update stream closed after it had opened (Mac: 更新の接続が切れました。再接続しています。).
    public const string StreamEndedCode = "EVENTS_ENDED";
    public static string StreamEndedMessage  => CoreStrings.BellApi_StreamEndedMessage_1;
    // Mac events(): connecting failed (network, 429, 5xx); retried by the caller.
    public static string ConnectFailedMessage  => CoreStrings.BellApi_ConnectFailedMessage_1;
    // A 403 that carries a server error code is an app refusal (owner required), not a lost sign-in.
    public bool RequiresLogin => Status is HttpStatusCode.Unauthorized || Status is HttpStatusCode.Forbidden && Code is null || (int?)Status is >= 300 and < 400;
}

public sealed class BellApi : IDisposable
{
    public static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        RespectNullableAnnotations = true
    };
    private readonly HttpClient client;
    public Uri Origin { get; }
    public event Action? AuthenticationRequired;
    // a485: the server's own session token (app-sessions.md), sent on every request of this client (the only HttpClient, so the update stream and images carry it too). Null sends none.
    public string? SessionToken
    {
        get => client.DefaultRequestHeaders.Authorization?.Parameter;
        set
        {
            if (value != SessionToken) ClearCache();
            client.DefaultRequestHeaders.Authorization = string.IsNullOrEmpty(value) ? null : new AuthenticationHeaderValue("Bearer", value);
        }
    }

    // F71 / read-light.md D7: the last body per path, sent back as If-None-Match; memory only. The member and room lists stay; of the newest message pages at most 4, the oldest dropped first.
    private readonly ConcurrentDictionary<string, (EntityTagHeaderValue ETag, byte[] Body)> held = new();
    private readonly List<string> heldPages = []; // also the lock of both
    private const int HeldPageLimit = 4;
    public void ClearCache() { lock (heldPages) { held.Clear(); heldPages.Clear(); } }
    private static bool IsList(string path) => path.Split('?')[0] is "/api/bots" or "/api/rooms";
    // A page by cursor or by id is never asked for twice, so it is not kept.
    private static bool IsNewestPage(string path)
    {
        var parts = path.Split('?', 2);
        return parts[0].Split('/') is ["", "api", "rooms" or "bots", _, "messages"]
            && (parts.Length == 1 || parts[1].Split('&').All(part => part.Split('=')[0] is not ("before" or "before_at" or "after" or "after_at" or "ids")));
    }
    private void Keep(string path, EntityTagHeaderValue? tag, byte[] body)
    {
        lock (heldPages)
        {
            heldPages.Remove(path);
            if (tag is null) { held.TryRemove(path, out _); return; }
            held[path] = (tag, body);
            if (!IsNewestPage(path)) return;
            heldPages.Add(path);
            if (heldPages.Count > HeldPageLimit) { held.TryRemove(heldPages[0], out _); heldPages.RemoveAt(0); }
        }
    }

    public BellApi(Uri origin, HttpMessageHandler? handler = null, CookieContainer? cookies = null)
    {
        Origin = origin;
        client = new HttpClient(handler ?? new HttpClientHandler { AllowAutoRedirect = false, CookieContainer = cookies ?? new CookieContainer() })
        {
            BaseAddress = origin,
            Timeout = Timeout.InfiniteTimeSpan
        };
        if (AppLanguage.Current is { } language) client.DefaultRequestHeaders.AcceptLanguage.ParseAdd(language);
    }

    // A reused connection whose leg was cut answers nothing: each read waits 15 s, then a timed-out GET is sent once more (the cancelled connection is closed, so the second one is new). GET has no side effect, so repeating it is safe.
    public static readonly TimeSpan ReadTimeout = TimeSpan.FromSeconds(15);
    public async Task<T> GetAsync<T>(string path, CancellationToken token = default, TimeSpan? limit = null)
    {
        for (var attempt = 0; ; attempt++)
        {
            // The timer decides, not the exception type: Android's OkHttp ends a cancelled request with IOException("Canceled").
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
            timeout.CancelAfter(limit ?? ReadTimeout);
            try
            {
                using var request = new HttpRequestMessage(HttpMethod.Get, path);
                // Server-worded text in an answer (Owner's unset name, AI sign-in and switching) is written in the request's language.
                NameUiLanguage(request);
                return await JsonAsync<T>(request, timeout.Token, Timeout.InfiniteTimeSpan);
            }
            catch (Exception) when (attempt == 0 && timeout.IsCancellationRequested && !token.IsCancellationRequested) { }
        }
    }

    public Task<string> SendAsync(ChatTarget target, string text, string[]? targets, CancellationToken token = default)
        => SendAsync(target, text, [], targets, token);
    // Returns the id the history will carry for this message (Mac messageID(for:)): a room answers "id", a member "delivery_id"
    // (src/conversation/results.mjs user.post; the Mac reads it through convertFromSnakeCase).
    private static bool IsImage(ImageAttachment attachment) => attachment.Mime.StartsWith("image/", StringComparison.Ordinal);
    public async Task<string> SendAsync(ChatTarget target, string text, ImageAttachment[] images, string[]? targets, CancellationToken token = default, string? replyTo = null, QuoteSelection? selection = null, ForwardSource? forward = null, ShareContent? share = null, string? mode = null, string? cloneId = null)
    {
        // reply_to is left out unless set: the server refuses anything that is not a non-empty string (reply.md "Request").
        var body = new Dictionary<string, object?> { ["message"] = TextContent.Normalize(text), ["images"] = images.Where(IsImage).Select(image => new ImagePayload(image.Mime, Convert.ToBase64String(image.Bytes))).ToArray(), ["targets"] = targets };
        // files only when there are some, so a post without files is exactly as before (forward.md "Files").
        if (images.Where(image => !IsImage(image)).Select(file => new FilePayload(file.Name, file.Mime, Convert.ToBase64String(file.Bytes))).ToArray() is { Length: > 0 } files) body["files"] = files;
        if (mode is not null && target.IsRoom) body["mode"] = mode;
        if (cloneId is not null && !target.IsRoom) body["clone_id"] = cloneId;
        if (replyTo is not null) body["reply_to"] = replyTo;
        if (share is not null)
        {
            var shared = new Dictionary<string, object?>();
            if (!string.IsNullOrEmpty(share.App)) shared["app"] = share.App;
            if (!string.IsNullOrEmpty(share.Text)) shared["text"] = TextContent.Normalize(share.Text);
            if (share.Urls.Length != 0) shared["urls"] = share.Urls;
            body["share"] = shared;
        }
        if (forward is not null) body["forward"] = new { source = new { kind = forward.Kind, id = forward.Id }, message_id = forward.MessageId };
        if (replyTo is not null && selection is not null) body["reply_quote"] = selection.Start is { } start ? new { text = TextContent.Normalize(selection.Text), start } : new { text = TextContent.Normalize(selection.Text) };
        using var request = new HttpRequestMessage(HttpMethod.Post, target.Path + "/messages") { Content = JsonContent.Create(body, options: Json) };
        var result = await JsonAsync<JsonElement>(request, token);
        if (result.ValueKind == JsonValueKind.Object && result.TryGetProperty(target.IsRoom ? "id" : "delivery_id", out var id) && id.ValueKind == JsonValueKind.String && id.GetString() is { Length: > 0 } accepted) return accepted;
        throw new BellApiException(CoreStrings.BellApi_SendAsync_1);
    }

    // Never retried by the caller: a stop whose result is unknown is reported, not resent.
    public async Task<BotStopOutcome> StopBotAsync(string botId, CancellationToken token = default)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, new ChatTarget(botId, false).Path + "/stop");
        var (result, status) = await JsonWithStatusAsync<BotStopResponse>(request, token);
        return result.Outcome(status, botId) ?? throw new BellApiException(CoreStrings.BellApi_StopBotAsync_1);
    }
    // hostClose: the caller embeds the panel and can intercept its ×; a server that draws it says so and gets close=1 (workspace README "App frames").
    public async Task<Uri> WorkspacePanelAsync(string? botId, string? path, CancellationToken token = default, string? roomId = null, bool hostClose = false)
    {
        var ticket = await PostAsync<PanelTicket>("/api/workspace/panel-ticket", new { botId, roomId, path }, token);
        return new Uri(Origin, hostClose && ticket.HostClose ? ticket.OpenPath + (ticket.OpenPath.Contains('?') ? "&" : "?") + "close=1" : ticket.OpenPath);
    }
    public async Task<T> PostAsync<T>(string path, object body, CancellationToken token = default, TimeSpan? limit = null)
        => await WriteAsync<T>(HttpMethod.Post, path, body, token, limit);
    // Following the OS language sends no Accept-Language; a request whose answer or stored text depends on it names the UI culture in effect.
    private static void NameUiLanguage(HttpRequestMessage request)
    {
        if (AppLanguage.Current is null && System.Globalization.CultureInfo.CurrentUICulture.Name is { Length: > 0 } ui) request.Headers.AcceptLanguage.ParseAdd(ui);
    }
    public async Task<T> PostInUiLanguageAsync<T>(string path, object body, CancellationToken token = default)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, path) { Content = JsonContent.Create(body, options: Json) };
        NameUiLanguage(request);
        return await JsonAsync<T>(request, token);
    }
    public async Task<T> WriteAsync<T>(HttpMethod method, string path, object body, CancellationToken token = default, TimeSpan? limit = null)
    {
        using var request = new HttpRequestMessage(method, path) { Content = JsonContent.Create(body, options: Json) };
        return await JsonAsync<T>(request, token, limit);
    }
    public async Task DeleteAsync(string path, CancellationToken token = default)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token); timeout.CancelAfter(TimeSpan.FromSeconds(30));
        using var request = new HttpRequestMessage(HttpMethod.Delete, path);
        using var response = await client.SendAsync(request, timeout.Token);
        await ValidateAsync(response, timeout.Token);
    }
    public async Task<SecretRequest> FinishSecretAsync(string id, SecretSubmission? submission, CancellationToken token = default)
    {
        // 専用POST。値を例外・診断へ含めず、リダイレクト先へ本文を渡さない。
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, $"/api/secret-requests/{Uri.EscapeDataString(id)}/{(submission is null ? "cancel" : "submit")}")
            {
                Content = JsonContent.Create(submission?.Body ?? [], options: Json)
            };
            request.Headers.CacheControl = new CacheControlHeaderValue { NoStore = true };
            return (await JsonAsync<SecretResponse>(request, token)).Request;
        }
        catch (Exception) { throw new BellApiException(CoreStrings.BellApi_FinishSecretAsync_1); }
    }

    public async Task<OwnerQuestion> AnswerAsync(string id, string? choice, string? text, CancellationToken token = default)
        => (await PostAsync<QuestionResponse>($"/api/owner-questions/{Uri.EscapeDataString(id)}/answer", new { choice, text = text is null ? null : TextContent.Normalize(text) }, token)).Question;

    // An answer is not idempotent: the caller never resends it by itself (conversation machine-stream.md "Answer route").
    public async Task<MachineRequest> AnswerSeatRequestAsync(string id, MachineAnswer[]? answers, string? decision, CancellationToken token = default)
        => (await PostAsync<SeatRequestResponse>($"/api/seat-requests/{Uri.EscapeDataString(id)}/answer", answers is null ? new { decision } : (object)new { answers = answers.Select(a => new { indexes = a.Indexes, other = a.Other is null ? null : TextContent.Normalize(a.Other) }) }, token)).Request;

    public async Task<byte[]> ImageAsync(string path, CancellationToken token = default)
    {
        var url = new Uri(Origin, path);
        if (url.GetLeftPart(UriPartial.Authority) != Origin.GetLeftPart(UriPartial.Authority))
            throw new BellApiException(CoreStrings.BellApi_ImageAsync_1);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
        timeout.CancelAfter(TimeSpan.FromSeconds(30));
        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        using var response = await client.SendAsync(request, timeout.Token);
        await ValidateAsync(response, timeout.Token);
        if (response.Content.Headers.ContentType?.MediaType is not ("image/png" or "image/jpeg" or "image/webp" or "image/gif"))
            throw new BellApiException(CoreStrings.BellApi_ImageAsync_2);
        return await response.Content.ReadAsByteArrayAsync(timeout.Token);
    }

    // A large member takes minutes to export, so there is no total limit: only silence ends it, longer than the server's 30 s promise.
    public TimeSpan ExportSilenceLimit { get; init; } = TimeSpan.FromSeconds(60);

    // The answer goes to a temporary file beside `path`, which replaces it only when the whole document has arrived.
    public async Task ExportAsync(ChatTarget target, string path, CancellationToken token = default)
    {
        using var silence = CancellationTokenSource.CreateLinkedTokenSource(token);
        silence.CancelAfter(ExportSilenceLimit);
        using var request = new HttpRequestMessage(HttpMethod.Get, target.Path + "/export");
        NameUiLanguage(request);
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, silence.Token);
        await ValidateAsync(response, silence.Token);
        if (response.Content.Headers.ContentType?.MediaType != "application/json")
            throw new BellApiException(CoreStrings.BellApi_JsonWithStatusAsync_1);
        var part = path + "." + Guid.NewGuid().ToString("N") + ".part";
        try
        {
            await using (var source = await response.Content.ReadAsStreamAsync(silence.Token))
            await using (var file = File.Create(part))
            {
                var buffer = new byte[81920];
                while (true)
                {
                    silence.CancelAfter(ExportSilenceLimit);
                    var read = await source.ReadAsync(buffer, silence.Token);
                    if (read == 0) break;
                    await file.WriteAsync(buffer.AsMemory(0, read), token);
                }
            }
            if (!await Task.Run(() => IsExport(part), token)) throw new BellApiException(CoreStrings.BellApi_ExportAsync_1);
            File.Move(part, path, true);
        }
        finally { File.Delete(part); }
    }

    // Reads the saved document a block at a time: whole, well-formed JSON with the export format at its top level.
    private static bool IsExport(string path)
    {
        using var file = File.OpenRead(path);
        var buffer = new byte[65536];
        var held = 0;
        var state = new JsonReaderState();
        bool formatNext = false, format = false;
        try
        {
            while (true)
            {
                var read = file.Read(buffer, held, buffer.Length - held);
                held += read;
                var reader = new Utf8JsonReader(buffer.AsSpan(0, held), read == 0, state);
                while (reader.Read())
                {
                    if (formatNext) format = reader.TokenType == JsonTokenType.String && reader.ValueTextEquals("bellteam.conversation.v1");
                    formatNext = reader.TokenType == JsonTokenType.PropertyName && reader.CurrentDepth == 1 && reader.ValueTextEquals("format");
                }
                if (read == 0) return format;
                state = reader.CurrentState;
                var used = (int)reader.BytesConsumed;
                buffer.AsSpan(used, held - used).CopyTo(buffer);
                held -= used;
                if (held == buffer.Length) Array.Resize(ref buffer, buffer.Length * 2); // one token longer than the block
            }
        }
        catch (JsonException) { return false; }
    }

    /// <summary>One call whose error bodies the caller maps itself (the 決裁箱 routes answer 402/403/409 with {error:{code,state,decision}}): the status and the JSON body, never thrown for a 4xx/5xx.
    /// A lost sign-in (redirect, 401, a 403 that is not JSON) fires <see cref="AuthenticationRequired"/> and throws like every other call; a network failure or timeout throws as HttpClient does.</summary>
    public async Task<(int Status, JsonElement? Body)> RawAsync(HttpMethod method, string path, object? body = null, string? idempotencyKey = null, CancellationToken token = default, TimeSpan? limit = null)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
        timeout.CancelAfter(limit ?? TimeSpan.FromSeconds(30));
        using var request = new HttpRequestMessage(method, path);
        if (body is not null) request.Content = JsonContent.Create(body, options: Json);
        if (idempotencyKey is not null) request.Headers.TryAddWithoutValidation("Idempotency-Key", idempotencyKey);
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        using var response = await client.SendAsync(request, timeout.Token);
        var status = (int)response.StatusCode;
        var isJson = response.Content.Headers.ContentType?.MediaType == "application/json";
        if (status is >= 300 and < 400 || status == 401 || status == 403 && !isJson)
        {
            AuthenticationRequired?.Invoke();
            throw new BellApiException(CoreStrings.BellApi_RawAsync_1, response.StatusCode);
        }
        if (!isJson) return (status, null);
        try { using var document = JsonDocument.Parse(await response.Content.ReadAsStringAsync(timeout.Token)); return (status, document.RootElement.Clone()); }
        catch (JsonException) { return (status, null); }
    }

    private async Task<T> JsonAsync<T>(HttpRequestMessage request, CancellationToken token, TimeSpan? limit = null) => (await JsonWithStatusAsync<T>(request, token, limit)).Value;
    private async Task<(T Value, int Status)> JsonWithStatusAsync<T>(HttpRequestMessage request, CancellationToken token, TimeSpan? limit = null)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
        timeout.CancelAfter(limit ?? TimeSpan.FromSeconds(30));
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        var kept = request.Method == HttpMethod.Get && request.RequestUri?.OriginalString is { } path && (IsList(path) || IsNewestPage(path)) ? path : null;
        (EntityTagHeaderValue ETag, byte[] Body) sent = default;
        if (kept is not null)
        {
            request.Headers.AcceptEncoding.Add(new StringWithQualityHeaderValue("gzip"));
            if (held.TryGetValue(kept, out sent)) request.Headers.IfNoneMatch.Add(sent.ETag);
        }
        using var response = await client.SendAsync(request, timeout.Token);
        // Before ValidateAsync: a 304 is this read's success, not a redirect to a sign-in.
        if (response.StatusCode == HttpStatusCode.NotModified && sent.Body is not null) return (Parse<T>(sent.Body), 200);
        await ValidateAsync(response, timeout.Token);
        if (response.Content.Headers.ContentType?.MediaType != "application/json")
            throw new BellApiException(CoreStrings.BellApi_JsonWithStatusAsync_1);
        var body = await response.Content.ReadAsByteArrayAsync(timeout.Token);
        // The apps' handlers do not decompress, so the one request that asks for gzip reads it here.
        if (response.Content.Headers.ContentEncoding.Contains("gzip"))
        {
            using var plain = new MemoryStream();
            using (var zip = new GZipStream(new MemoryStream(body), CompressionMode.Decompress)) zip.CopyTo(plain);
            body = plain.ToArray();
        }
        var value = Parse<T>(body);
        if (kept is not null) Keep(kept, response.Headers.ETag, body);
        return (value, (int)response.StatusCode);
    }

    private static T Parse<T>(byte[] body)
    {
        try { return JsonSerializer.Deserialize<T>(new MemoryStream(body), Json) ?? throw new BellApiException(CoreStrings.BellApi_JsonWithStatusAsync_2); }
        catch (JsonException error) { throw new BellApiException(CoreStrings.BellApi_JsonWithStatusAsync_3(error.Message)); }
    }

    private async Task ValidateAsync(HttpResponseMessage response, CancellationToken token)
    {
        var status = (int)response.StatusCode;
        // Every server 403 is a JSON {"error": "..._OWNER_REQUIRED"} refusal; Cloudflare Access answers with a redirect, 401 or a non-JSON 403.
        // Only the latter means "sign in again" (Kiro: keep the Cloudflare Access text for a real access failure only).
        string? body = null;
        if (status == 403 && response.Content.Headers.ContentType?.MediaType == "application/json")
        {
            body = await response.Content.ReadAsStringAsync(token);
            if (ErrorCode(body) is { } refusal && refusal != "UNAUTHORIZED") throw new BellApiException("BellTeam: " + refusal, response.StatusCode, refusal);
        }
        if (status is >= 300 and < 400 || status is 401 or 403)
        {
            AuthenticationRequired?.Invoke();
            throw new BellApiException(CoreStrings.BellApi_RawAsync_1, response.StatusCode);
        }
        if (response.IsSuccessStatusCode) return;
        body ??= await response.Content.ReadAsStringAsync(token);
        string detail = $"HTTP {status}"; string? code = null, reason = null;
        if (response.Content.Headers.ContentType?.MediaType == "application/json")
        {
            try
            {
                using var document = JsonDocument.Parse(body);
                var root = document.RootElement;
                if (root.TryGetProperty("error", out var codeValue) && codeValue.ValueKind == JsonValueKind.String) code = codeValue.GetString();
                if (root.TryGetProperty("reason", out var reasonValue) && reasonValue.ValueKind == JsonValueKind.String) reason = reasonValue.GetString();
                if (root.TryGetProperty("message", out var message) && message.ValueKind == JsonValueKind.String)
                    detail = message.GetString()!;
                else if (root.TryGetProperty("error", out var error) && error.ValueKind == JsonValueKind.String)
                    detail = error.GetString()!;
            }
            catch (JsonException) { detail += CoreStrings.BellApi_ValidateAsync_2; }
        }
        throw new BellApiException("BellTeam: " + detail, response.StatusCode, code, reason);
    }
    private static string? ErrorCode(string body)
    {
        try
        {
            using var document = JsonDocument.Parse(body);
            if (document.RootElement.ValueKind != JsonValueKind.Object || !document.RootElement.TryGetProperty("error", out var error)) return null;
            if (error.ValueKind == JsonValueKind.String) return error.GetString() is { Length: > 0 } value ? value : null;
            if (error.ValueKind == JsonValueKind.Object && error.TryGetProperty("code", out var code) && code.ValueKind == JsonValueKind.String)
                return code.GetString() is { Length: > 0 } nested ? nested : null;
            return null;
        }
        catch (JsonException) { return null; }
    }

    private static readonly TimeSpan EventSilenceTimeout = TimeSpan.FromSeconds(60);

    public async IAsyncEnumerable<JsonElement> EventsAsync([EnumeratorCancellation] CancellationToken token = default)
    {
        await foreach (var (_, payload) in NamedEventsAsync(token)) yield return payload;
    }

    public async IAsyncEnumerable<(string? Name, JsonElement Payload)> NamedEventsAsync([EnumeratorCancellation] CancellationToken token = default)
    {
        using var response = await OpenEventStreamAsync("/api/events", token);
        await using var stream = await response.Content.ReadAsStreamAsync(token);
        using var silence = CancellationTokenSource.CreateLinkedTokenSource(token);
        silence.CancelAfter(EventSilenceTimeout);
        await using var enumerator = SseReader.ReadNamedAsync(stream, () => silence.CancelAfter(EventSilenceTimeout), silence.Token).GetAsyncEnumerator(silence.Token);
        while (true)
        {
            bool moved;
            try { moved = await enumerator.MoveNextAsync(); }
            catch (OperationCanceledException) when (!token.IsCancellationRequested)
            {
                throw new BellApiException(BellApiException.StreamEndedMessage, code: BellApiException.StreamEndedCode);
            }
            if (!moved) break;
            yield return enumerator.Current;
        }
        throw new BellApiException(BellApiException.StreamEndedMessage, code: BellApiException.StreamEndedCode);
    }

    /// <summary>GET /api/work-graph/events: named snapshot/change events. Bad JSON throws <see cref="JsonException"/>, which the work graph shows and reconnects on.</summary>
    public async IAsyncEnumerable<WorkGraphEvent> WorkGraphEventsAsync(Action onActivity, [EnumeratorCancellation] CancellationToken token = default)
    {
        await foreach (var (name, data) in EventStreamAsync("/api/work-graph/events", onActivity, token))
        {
            using var document = JsonDocument.Parse(data);
            yield return new WorkGraphEvent(name, document.RootElement.Clone());
        }
    }

    /// <summary>Named SSE events of one stream. <paramref name="onActivity"/> runs on open and for every line; the stream ending is an error (the caller reconnects).</summary>
    public async IAsyncEnumerable<(string? Name, string Data)> EventStreamAsync(string path, Action onActivity, [EnumeratorCancellation] CancellationToken token = default)
    {
        using var response = await OpenEventStreamAsync(path, token);
        onActivity();
        await using var stream = await response.Content.ReadAsStreamAsync(token);
        await foreach (var item in SseReader.ReadRawAsync(stream, onActivity, token)) yield return item;
        throw new BellApiException(BellApiException.StreamEndedMessage, code: BellApiException.StreamEndedCode);
    }

    private async Task<HttpResponseMessage> OpenEventStreamAsync(string path, CancellationToken token)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, path);
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("text/event-stream"));
        using var handshake = CancellationTokenSource.CreateLinkedTokenSource(token);
        handshake.CancelAfter(TimeSpan.FromSeconds(30));
        var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, handshake.Token);
        try
        {
            await ValidateAsync(response, handshake.Token);
            handshake.CancelAfter(Timeout.InfiniteTimeSpan);
            if (response.Content.Headers.ContentType?.MediaType != "text/event-stream")
                throw new BellApiException(CoreStrings.BellApi_OpenEventStreamAsync_1);
            return response;
        }
        catch { response.Dispose(); throw; }
    }

    public void Dispose() { ClearCache(); client.Dispose(); }
}
