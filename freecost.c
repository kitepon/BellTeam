// freecost <hold seconds> [go-file] [lists]: builds a pile with the make-up of the Owner's heap (14,469 lists of 231,000 bytes = ~160 rows, each row with references
// to shared texts, and 1.54 million texts of 672 bytes), optionally waits for go-file, then lets go of all of it on one thread as the quit does, and prints the time.
#include <mach/mach.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#define MAX 14469
#define ROWS 160
#define ROW 1440
#define REFS 10
typedef struct { _Atomic long refs; char text[664]; } Text;
typedef struct { Text *t[REFS]; char rest[ROW - 8 * REFS]; } Row;
static double now(void){return clock_gettime_nsec_np(CLOCK_UPTIME_RAW)/1e6;}
static void show(const char*w){task_vm_info_data_t i;mach_msg_type_number_t n=TASK_VM_INFO_COUNT;task_info(mach_task_self(),TASK_VM_INFO,(task_info_t)&i,&n);
 printf("%s resident=%lluMB compressed=%lluMB footprint=%lluMB\n",w,i.internal>>20,i.compressed>>20,i.phys_footprint>>20);fflush(stdout);}
static void fill(char*p,size_t n){for(size_t i=0;i+4<=n;i+=4)*(unsigned*)(p+i)=(i%16)?(unsigned)i:arc4random();}
static Text*text(void){Text*t=malloc(sizeof*t);t->refs=0;fill(t->text,sizeof t->text-4);return t;}
int main(int c,char**v){static Row*lists[MAX];int LISTS=c>3?atoi(v[3]):MAX;Text*cur[ROWS][REFS];
 for(int r=0;r<ROWS;r++)for(int k=0;k<REFS;k++)cur[r][k]=text();
 for(int l=0;l<LISTS;l++){for(int r=ROWS-10;r<ROWS;r++)for(int k=0;k<REFS;k++)cur[r][k]=text(); // the 10 newest rows are read again each time
  lists[l]=malloc(ROWS*sizeof(Row));for(int r=0;r<ROWS;r++){fill(lists[l][r].rest,sizeof lists[l][r].rest);for(int k=0;k<REFS;k++){lists[l][r].t[k]=cur[r][k];cur[r][k]->refs++;}}}
 show("built");if(c>2)while(access(v[2],F_OK))sleep(1);sleep(atoi(v[1]));show("before");
 double t=now();for(int l=0;l<LISTS;l++){for(int r=0;r<ROWS;r++)for(int k=0;k<REFS;k++){Text*x=lists[l][r].t[k];if(--x->refs==0)free(x);}free(lists[l]);}
 printf("let go in %.0f ms\n",now()-t);show("after");}
