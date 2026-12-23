FROM ghcr.io/open-telemetry/opentelemetry-operator/autoinstrumentation-dotnet:1.19.1 AS otel

FROM mcr.microsoft.com/dotnet/sdk:10.0 AS build
WORKDIR /src
COPY --from=abstock-source /src/ src/
RUN dotnet restore src/ABStock.UI/ABStock.UI.csproj
RUN dotnet publish src/ABStock.UI/ABStock.UI.csproj --configuration Release \
    --no-restore --output /app/publish /p:UseAppHost=false

FROM mcr.microsoft.com/dotnet/aspnet:10.0
WORKDIR /app
COPY --from=build /app/publish .
COPY --from=otel /autoinstrumentation /opt/otel
RUN mkdir -p /app/data /home/app/.aspnet/DataProtection-Keys \
    && chown -R app:app /app/data /home/app/.aspnet

USER app
ENV ASPNETCORE_HTTP_PORTS=8080 \
    OTEL_DOTNET_AUTO_HOME=/opt/otel \
    DOTNET_STARTUP_HOOKS=/opt/otel/net/OpenTelemetry.AutoInstrumentation.StartupHook.dll \
    DOTNET_ADDITIONAL_DEPS=/opt/otel/AdditionalDeps \
    DOTNET_SHARED_STORE=/opt/otel/store
EXPOSE 8080
ENTRYPOINT ["dotnet", "ABStock.UI.dll"]
