// Iterative merge sort avoids a recursive stack on wide directories.
// Bound transient allocation, keep libc fallback under memory pressure.
static void order(Listing *v){
    size_t n=v->count;
    if(n<2)return;
    // Often the lower filesystem already yields sorted ranges. Merge two
    // ordered runs directly; fall back to general sorting for any other order.
    size_t split=0;
    for(size_t i=1;i<n;i++){
        if(by_name(v->names+i-1,v->names+i)>0){
            if(split){split=n;break;}
            split=i;
        }
    }
    if(!split)return;
    Entry *tmp=n<=262144?malloc(n*sizeof *tmp):NULL;
    if(!tmp){qsort(v->names,n,sizeof *tmp,by_name);return;}
    Entry *a=v->names,*b=tmp;
    if(split<n){
        size_t i=0,j=split;
        for(size_t x=0;x<n;x++)b[x]=(j==n||(i<split&&by_name(a+i,a+j)<=0))?a[i++]:a[j++];
        free(v->names);v->names=tmp;v->capacity=n;return;
    }
    for(size_t width=1;width<n;width*=2){
        for(size_t k=0;k<n;k+=2*width){
            size_t m=k+width<n?k+width:n,r=k+2*width<n?k+2*width:n;
            size_t i=k,j=m;
            for(size_t x=k;x<r;x++)b[x]=(j>=r||(i<m&&by_name(a+i,a+j)<=0))?a[i++]:a[j++];
        }
        Entry *swap=a;a=b;b=swap;
    }
    if(a!=v->names)memcpy(v->names,a,n*sizeof *tmp);
    free(tmp);
}
