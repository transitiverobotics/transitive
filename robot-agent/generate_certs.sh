#!/bin/bash

set -e

DIR=~/.transitive
NODE=$DIR/usr/bin/node
NPM="$NODE $DIR/usr/bin/npm"

# get certificate request for the named CN (i.e., `userId:deviceId`)
generate_cert_request() {
  CN=$1

  # generate certificate signing request for MQTT broker
  echo "  generating CSR"
  mkdir -p $DIR/certs
  # openssl rand -out .rnd -writerand ~/.rnd # seems to be required on some systems
  openssl rand 2048 > $HOME/.rnd
  # openssl genrsa -out $DIR/certs/client.key -rand $DIR/.rnd 2048 2>/dev/null
  openssl genrsa -out $DIR/certs/client.key 2048 2>/dev/null
  openssl req -out $DIR/certs/client.csr -key $DIR/certs/client.key -new -subj "/CN=$CN"
}


echo "Generating SSL certificate"

cd $DIR
. .env

if [[ -e $DIR/certs/client.crt ]]; then

  # Check whether the certificate needs to be renewed, see
  # https://github.com/transitiverobotics/issues/issues/741#issuecomment-7681847120
  THRESHOLD_DATE='2027-01-01'
  DATE=$(openssl x509 -in $DIR/certs/client.crt --noout -startdate | cut -d '=' -f 2)
  ISODATE=$(date -u -d "$DATE" +%Y-%m-%d)

  # if ( ! node -e "if (new Date('$DATE') < new Date('$THRESHOLD_DATE')) process.exit(1)"); then
  if ( ! $ISODATE < $THRESHOLD_DATE ); then
    echo "  certificate exists but is too old, renewing"

    echo "  backing up old certificate"
    OLDDIR=$DIR/certs/old/$ISODATE
    mkdir -p $OLDDIR
    mv $DIR/certs/client* $OLDDIR

    CN=$(openssl x509 -in $OLDDIR/client.crt --noout -subject | cut -d '=' -f3)
    generate_cert_request $CN

    # force https (older self-deployments use http but now support https)
    url="${TR_INSTALL_HOST//http:/https:}/csr"
    echo "  sending CSR to $url"

    if [[ ! $TR_INSTALL_HOST =~ transitiverobotics.com$ ]]; then
      # for self-hosted deployments we accept self-signed certificates
      INSECURE="-k";
    fi;

    if ( ! curl -sf $INSECURE -X POST --cert $OLDDIR/client.crt --key $OLDDIR/client.key --data-binary @$DIR/certs/client.csr $url -o $DIR/certs/client.crt ); then
      echo "  certificate renewal failed, restoring old";
      mv $OLDDIR/* $DIR/certs
    else
      echo "  certificate renewed successfully";
    fi;

  else
    echo "  certificate already exists, not replacing";
  fi;

else
  . .token

  # HASH=${TR_INSTALL_HASH//[^a-zA-Z0-9\-\_]/} # see #580
  HASH=${TR_INSTALL_HASH//[^a-zA-Z0-9]/}
  if [[ -z $HASH ]]; then
    echo "  computing hashed machine-id"
    DEVICEID=$(cat /etc/machine-id)
    # if machine has no id yet, create a random one
    [[ -z $DEVICEID ]] && DEVICEID=$(openssl rand -base64 20)

    # compute sha256sum of machine-id (or random id), take first 10 chars of it's
    # base64 encoding, with special characters removed; The d_ ensures that the id
    # is not a decimal number, to avoid #164.
    HASH=$(echo $DEVICEID | sha256sum | cut -c -10)
    echo "  using device hash: $HASH"
  else
    echo "  using (sanitized) hash provided in env var: $HASH"
  fi;

  ID=d_$HASH
  echo "TR_DEVICEID=$ID" >> .env

  # generate certificate signing request for MQTT broker
  # echo "  generating CSR"
  # mkdir -p $DIR/certs
  # # openssl rand -out .rnd -writerand ~/.rnd # seems to be required on some systems
  # openssl rand 2048 > $HOME/.rnd
  # # openssl genrsa -out $DIR/certs/client.key -rand $DIR/.rnd 2048 2>/dev/null
  # openssl genrsa -out $DIR/certs/client.key 2048 2>/dev/null
  # openssl req -out $DIR/certs/client.csr -key $DIR/certs/client.key -new -subj "/CN=$TR_USERID:$ID"
  generate_cert_request $TR_USERID:$ID

  # send certificate signing request to cloud
  echo "  sending CSR to $TR_INSTALL_HOST"
  # url-encode token: https://stackoverflow.com/a/10797966/1087119
  url=$(curl -s -o /dev/null -w %{url_effective} --get --data-urlencode "token=$TR_ROBOT_TOKEN" "$TR_INSTALL_HOST/csr")
  curl -sf --data-binary @$DIR/certs/client.csr $url -o $DIR/certs/client.crt

  rm .token
  echo "  done generating certificates"
fi;
