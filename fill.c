// fill <MB>: takes that much memory with contents that do not compress, and keeps touching nothing until killed.
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
int main(int c,char**v){size_t n=(size_t)atoi(v[1])<<20;for(size_t i=0;i<n;i+=1<<20){char*p=malloc(1<<20);arc4random_buf(p,1<<20);}printf("filled %s MB\n",v[1]);fflush(stdout);pause();}
