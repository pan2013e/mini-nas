// Local aggregate counters only. No identifiers, filenames, samples or network.
// Each enabled mount overwrites one private bounded JSON file on a slow clock.
static int telemetry;
static atomic_ulong t_write_bytes,t_errors,t_moves,t_move_bytes,t_skips,t_pins,t_direct;
static atomic_ulong t_reads,t_writes;
#define COUNT(t,v) do{if(telemetry)atomic_fetch_add_explicit(&(t),(unsigned long)(v),memory_order_relaxed);}while(0)
static void emit_stats(void){
    if(!telemetry)return;
    char buf[768];
    int n=snprintf(buf,sizeof buf,
        "{\"version\":1,\"at\":%lld,\"reads\":%lu,\"writes\":%lu,\"written\":%lu,"
        "\"attributes\":%lu,\"lists\":%lu,\"open\":%lu,\"direct\":%lu,"
        "\"moves\":%lu,\"moved\":%lu,\"skipped\":%lu,\"errors\":%lu,\"sealed\":%d}\n",
        (long long)time(NULL),atomic_load(&t_reads),atomic_load(&t_writes),atomic_load(&t_write_bytes),
        atomic_load(&attrs),atomic_load(&lists),atomic_load(&t_pins),atomic_load(&t_direct),
        atomic_load(&t_moves),atomic_load(&t_move_bytes),atomic_load(&t_skips),atomic_load(&t_errors),atomic_load(&blocked));
    if(n<=0||(size_t)n>=sizeof buf)return;
    int fd=openat(statefd,"metrics.new",O_CREAT|O_EXCL|O_WRONLY|O_CLOEXEC|O_NOFOLLOW,0600);
    if(fd<0)return;
    int ok=write(fd,buf,n)==n;
    if(close(fd)||!ok||renameat(statefd,"metrics.new",statefd,"metrics.json"))unlinkat(statefd,"metrics.new",0);
}
