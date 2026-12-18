# ---------------------------------------------------------------------------
# MikroTik RouterOS v7 setup for the hotspot billing server
#
# Before running: create the hotspot itself with the wizard
#   IP > Hotspot > Hotspot Setup   (or:  /ip hotspot setup)
# on the interface/bridge your customers connect to.
#
# Then edit the three values below and paste this file into the terminal
# (or upload it and run:  /import setup.rsc).
# ---------------------------------------------------------------------------

:local billingServer "192.168.88.10"     ;# IP of the PC/server running the billing app
:local billingPort   "3000"
:local apiPassword   "CHANGE-THIS-PASSWORD"

# 1. Let the hotspot accept the plain username/password the portal posts back.
/ip hotspot profile set [find] login-by=http-pap,http-chap,cookie

# 2. Let customers reach the billing portal before they log in (walled garden).
/ip hotspot walled-garden ip add dst-address=$billingServer action=accept comment="billing portal"
/ip hotspot walled-garden add dst-host=$billingServer comment="billing portal"
# If you take online payments, add the payment provider's domains too, e.g.:
# /ip hotspot walled-garden add dst-host=*.your-payment-provider.com

# 3. A restricted router account the billing server uses for the REST API.
/user group add name=hotspot-billing policy=read,write,api,rest-api,test,!ftp,!local,!ssh,!telnet,!winbox,!reboot,!policy,!password,!sniff,!sensitive,!romon comment="hotspot billing server"
/user add name=hotspot-billing group=hotspot-billing password=$apiPassword address=($billingServer . "/32") comment="hotspot billing server"

# 4. Turn on the REST API (www service) and only allow the billing server to use it.
/ip service set www disabled=no address=($billingServer . "/32")

:put "Done. Now upload login.html to the hotspot folder and enter the router details in Admin > Settings."
